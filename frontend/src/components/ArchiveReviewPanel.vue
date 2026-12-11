<template>
  <section class="desk-panel archive-review" aria-labelledby="archive-review-title">
    <h3 id="archive-review-title">归档后转回复核</h3>
    <p class="hint">从已归档签发件接办修订回传；原归档与原回执不改动，只在此登记来件、合入或另办，并出具获准交阅的复核副本。</p>

    <div class="desk-field">
      <label>原归档签发件
        <select v-model="sourceReference" @change="onSourceChange">
          <option value="">请选择已归档签发件</option>
          <option v-for="ref in archivedSources" :key="ref" :value="ref">{{ ref }}</option>
        </select>
      </label>
    </div>

    <template v-if="sourceReference">
      <!-- 接回来件 -->
      <fieldset class="intake-box">
        <legend>接办修订回传</legend>
        <label>回传申请人（如 甲 / 乙）<input v-model="applicant" maxlength="120" placeholder="填写实际提交回传的申请人" /></label>
        <label>选择修订回传文件
          <input type="file" accept="application/json,.json" @change="onPickEdit" />
        </label>
      </fieldset>

      <!-- 来件清单与核定 -->
      <h4>复核来件（{{ view.requests.length }}）</h4>
      <p v-if="!view.requests.length" class="hint">该原归档还没有接办的回传来件。</p>
      <ul v-else class="request-list">
        <li v-for="request in view.requests" :key="request.id" class="request-item">
          <div class="request-head">
            <strong>{{ request.id }} · 申请人 {{ request.applicant }}</strong>
            <span class="tag" :class="`tag-${request.decision}`">{{ decisionLabel(request) }}</span>
            <span v-if="request.deliveredAt" class="tag tag-done">已实交 {{ request.deliveredAt }}</span>
          </div>
          <p class="mono">{{ request.sectionId }} → {{ request.replacement }}</p>
          <p class="hint">来件时间 {{ request.receivedAt }}<template v-if="request.followUpReference"> · 后续审阅 {{ request.followUpReference }}</template></p>

          <div v-if="!request.caseId" class="desk-actions">
            <form class="inline-form" @submit.prevent="openCase([request.id], $event)">
              <input name="note" required maxlength="1000" placeholder="复核说明（另办/合入理由）" />
              <button class="btn" type="submit">开复核办理</button>
            </form>
            <label v-if="openCases.length" class="inline-form">
              合入已有办理
              <select :value="''" @change="onFold(request.id, $event)">
                <option value="">请选择复核办理</option>
                <option v-for="c in openCases" :key="c.id" :value="c.id">{{ c.id }}（{{ c.requestIds.length }} 件）</option>
              </select>
            </label>
          </div>
          <div v-else class="desk-actions">
            <button class="btn" type="button" @click="goCase(request.caseId!)">打开 {{ request.caseId }}</button>
            <button
              v-if="!caseClosed(request.caseId!)"
              class="btn"
              type="button"
              @click="onSeparate(request)"
            >改为另办</button>
            <button
              v-if="request.deliveredAt && !request.followUpReference"
              class="btn primary"
              type="button"
              @click="onFollowUp(request)"
            >办后续审阅</button>
          </div>
        </li>
      </ul>

      <!-- 合办：一次勾选多份待核定来件开一次复核 -->
      <form v-if="pendingRequests.length" class="combine-box" @submit.prevent="onCombine($event)">
        <h4>合入一次复核</h4>
        <label v-for="request in pendingRequests" :key="request.id" class="check-line">
          <input v-model="combineIds" type="checkbox" :value="request.id" />
          {{ request.id }} · {{ request.applicant }} · {{ request.replacement }}
        </label>
        <input v-model="combineNote" required maxlength="1000" placeholder="合办理由" />
        <button class="btn primary" type="submit" :disabled="combineIds.length < 2">把选中来件合入一次复核</button>
      </form>

      <!-- 复核办理 -->
      <h4>复核办理与交阅授权</h4>
      <p v-if="!view.cases.length" class="hint">还没有复核办理。</p>
      <article v-for="reviewCase in view.cases" :key="reviewCase.id" class="case-card" :class="{ closed: reviewCase.closedAt }" :data-case-id="reviewCase.id">
        <header class="case-head">
          <strong>{{ reviewCase.id }}</strong>
          <span class="hint">{{ reviewCase.requestIds.length }} 份来件 · {{ reviewCase.decisionNote }}</span>
          <span v-if="reviewCase.closedAt" class="tag tag-done">已办结 {{ reviewCase.closedAt }}</span>
          <button v-else class="btn ghost" type="button" @click="onCloseCase(reviewCase.id)">办结</button>
        </header>

        <div v-for="applicant in applicantsOf(reviewCase)" :key="applicant" class="applicant-block">
          <h5>申请人 {{ applicant }}</h5>
          <table class="grant-table">
            <thead><tr><th>段落</th><th>格式</th><th>当前正文</th><th>获准交阅</th></tr></thead>
            <tbody>
              <tr v-for="section in sourceSections" :key="section.id">
                <td class="mono">{{ section.id }}</td>
                <td>{{ section.format }}</td>
                <td>{{ effectiveText(reviewCase, applicant, section) }}</td>
                <td>
                  <input
                    type="checkbox"
                    :checked="isGranted(reviewCase, applicant, section.id)"
                    :disabled="!!reviewCase.closedAt || isProtected(reviewCase, applicant, section.id)"
                    @change="onToggleGrant(reviewCase.id, applicant, section.id, ($event.target as HTMLInputElement).checked)"
                  />
                  <span v-if="isProtected(reviewCase, applicant, section.id)" class="hint">（来件段落不可撤）</span>
                </td>
              </tr>
            </tbody>
          </table>

          <div class="desk-actions">
            <button class="btn" type="button" @click="onPreview(reviewCase.id, applicant)">出具/刷新预览</button>
            <button class="btn primary" type="button" @click="onDeliver(reviewCase.id, applicant)">实交复核副本</button>
            <button
              v-if="hasDelivered(reviewCase.id, applicant)"
              class="btn"
              type="button"
              @click="onReplacement(reviewCase.id, applicant)"
            >再给一份（出新预览）</button>
            <label class="inline-form">核对复核回执
              <input type="file" accept="application/json,.json" @change="onReceipt($event, reviewCase.id, applicant)" />
            </label>
          </div>

          <ul class="copy-list">
            <li v-for="copy in copiesOf(reviewCase.id, applicant)" :key="copy.reference" class="copy-item">
              <span class="tag" :class="copy.state === '已交付' ? 'tag-done' : 'tag-preview'">{{ copy.state }}</span>
              <span class="mono">{{ copy.reference }}</span>
              <span class="hint">{{ copy.sections.map(s => s.id).join('、') || '无正文' }}</span>
              <button class="btn" type="button" @click="onDownload(copy)">下载副本</button>
              <span v-for="(delivery, idx) in copy.deliveries" :key="idx" class="hint">
                实交 {{ delivery.deliveredAt }}<template v-if="delivery.receipt"> · 回执 {{ delivery.receipt.acknowledgedAt }}</template>
              </span>
            </li>
          </ul>
        </div>
      </article>
    </template>

    <p v-if="message" class="desk-feedback" role="status">{{ message }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import {
  downloadJson,
  loadDocket,
  storageKey,
  updateDocket,
  verifyReturnedEdit,
} from '@/domain/material-circulation'
import type { Docket, ReturnedEdit, Section } from '@/domain/material-circulation'
import {
  archiveReviewSummary,
  buildPreview,
  closeReviewCase,
  createReviewFollowUp,
  deliverReviewCopy,
  foldRequest,
  intakeReviewRequest,
  listArchivedSources,
  openReviewCase,
  recordReviewReceipt,
  requestReplacementCopy,
  setGrant,
  separateRequest,
  verifyReviewReceipt,
} from '@/domain/archive-review'
import type { ReviewCase, ReviewCopy, ReviewRequest } from '@/domain/archive-review'

const emit = defineEmits<{ (event: 'open-review', reference: string): void }>()

const docket = ref<Docket>(loadDocket(localStorage))
const message = ref('')
const sourceReference = ref('')
const applicant = ref('')
const combineIds = ref<string[]>([])
const combineNote = ref('')

function refresh() {
  docket.value = loadDocket(localStorage)
}

function onStorage(event: StorageEvent) {
  // 接班或另一窗口办理后，重新打开原归档能看到最新来件与实交记录
  if (event.key === storageKey) refresh()
}

onMounted(() => window.addEventListener('storage', onStorage))
onUnmounted(() => window.removeEventListener('storage', onStorage))

function notify(error: unknown, fallback: string) {
  message.value = error instanceof Error ? error.message : fallback
}

const archivedSources = computed(() => listArchivedSources(docket.value))
const emptySummary = { sourceReference: '', requests: [] as ReviewRequest[], cases: [] as ReviewCase[], copies: [] as ReviewCopy[] }
const summary = computed(() =>
  sourceReference.value ? archiveReviewSummary(docket.value, sourceReference.value) : null)
const view = computed(() => summary.value ?? emptySummary)

const sourceDelivery = computed(() =>
  docket.value.deliveries.find(item => item.copy.reference === sourceReference.value) ?? null)
const sourceSections = computed<Section[]>(() => sourceDelivery.value?.copy.sections ?? [])

const pendingRequests = computed(() => view.value.requests.filter(request => !request.caseId))
const openCases = computed(() => view.value.cases.filter(reviewCase => !reviewCase.closedAt))

function goCase(caseId: string) {
  const element = document.querySelector(`[data-case-id="${caseId}"]`)
  element?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

function onSourceChange() {
  combineIds.value = []
  combineNote.value = ''
  message.value = ''
}

function decisionLabel(request: ReviewRequest): string {
  if (request.followUpReference) return '已出后续审阅'
  if (request.deliveredAt) return '已实交'
  return request.decision
}

function applicantsOf(reviewCase: ReviewCase): string[] {
  return [...new Set(view.value.requests
    .filter(request => reviewCase.requestIds.includes(request.id))
    .map(request => request.applicant))]
}

function isGranted(reviewCase: ReviewCase, name: string, sectionId: string): boolean {
  return (reviewCase.grants[name] ?? []).includes(sectionId)
}

function isProtected(reviewCase: ReviewCase, name: string, sectionId: string): boolean {
  return view.value.requests
    .some(request => reviewCase.requestIds.includes(request.id) &&
      request.applicant === name && request.sectionId === sectionId)
}

function effectiveText(reviewCase: ReviewCase, name: string, section: Section): string {
  const request = view.value.requests
    .find(item => reviewCase.requestIds.includes(item.id) && item.applicant === name && item.sectionId === section.id)
  return request ? request.replacement : section.text
}

function copiesOf(caseId: string, name: string): ReviewCopy[] {
  return docket.value.reviewCopies?.filter(copy => copy.caseId === caseId && copy.applicant === name) ?? []
}

function hasDelivered(caseId: string, name: string): boolean {
  return copiesOf(caseId, name).some(copy => copy.state === '已交付')
}

function caseClosed(caseId: string): boolean {
  return !!docket.value.reviewCases?.find(reviewCase => reviewCase.id === caseId)?.closedAt
}

async function onPickEdit(event: Event) {
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  target.value = ''
  if (!file || !sourceReference.value) return
  try {
    if (!applicant.value.trim()) throw new Error('请先填写回传申请人')
    const raw = JSON.parse(await file.text()) as Partial<ReturnedEdit>
    let edit: ReturnedEdit
    if (raw.reference === sourceReference.value) {
      // 针对原归档签发件的回传
      edit = await verifyReturnedEdit(JSON.stringify(raw), sourceDelivery.value!.copy)
    } else {
      // 针对该原档派生、已实交复核副本的回传：先定位副本再核对摘要
      const derived = docket.value.reviewCopies?.find(copy =>
        copy.reference === raw.reference && copy.state === '已交付' &&
        copy.sourceReference === sourceReference.value)
      if (!derived) throw new Error('回传不是针对本原归档或其已实交复核副本，无法接办')
      const plain = {
        reference: derived.reference,
        documentId: derived.documentId,
        revision: derived.revision,
        counterparty: derived.counterparty,
        sections: derived.sections,
        issuedAt: derived.issuedAt,
      }
      edit = await verifyReturnedEdit(JSON.stringify(raw), plain)
    }
    edit.applicant = applicant.value.trim()
    await updateAsync(current => intakeReviewRequest(current, edit, new Date().toISOString()))
    message.value = '修订回传已从原归档接办。'
  } catch (error) {
    notify(error, '修订回传无法接办')
  }
}

function mutate(action: (current: Docket) => void, feedback: string) {
  try {
    updateDocket(localStorage, action)
    refresh()
    message.value = feedback
  } catch (error) {
    notify(error, '操作未完成')
  }
}

async function updateAsync(action: (current: Docket) => Promise<unknown> | unknown, feedback = '已保存。') {
  const current = loadDocket(localStorage)
  await action(current)
  localStorage.setItem(storageKey, JSON.stringify(current))
  refresh()
  message.value = feedback
}

function openCase(ids: string[], event: Event) {
  const form = event.target as HTMLFormElement
  const note = String(new FormData(form).get('note') ?? '')
  mutate(
    current => openReviewCase(current, sourceReference.value, ids, note, new Date().toISOString()),
    ids.length > 1 ? '多份来件已合入一次复核。' : '已另开复核办理。',
  )
  form.reset()
}

function onFold(requestId: string, event: Event) {
  const select = event.target as HTMLSelectElement
  const caseId = select.value
  select.value = ''
  if (!caseId) return
  mutate(current => foldRequest(current, requestId, caseId), '来件已合入该次复核。')
}

function onCombine(event: Event) {
  event.preventDefault()
  if (combineIds.value.length < 2) return
  const ids = [...combineIds.value]
  const note = combineNote.value
  mutate(
    current => openReviewCase(current, sourceReference.value, ids, note, new Date().toISOString()),
    '选中来件已合入一次复核。',
  )
  combineIds.value = []
  combineNote.value = ''
}

function onSeparate(request: ReviewRequest) {
  const note = window.prompt('请填写另办理由', '该来件需单独复核')
  if (note === null) return
  mutate(
    current => separateRequest(current, request.id, note, new Date().toISOString()),
    '已改为另办并单独开案。',
  )
}

function onToggleGrant(caseId: string, name: string, sectionId: string, allowed: boolean) {
  mutate(current => setGrant(current, caseId, name, sectionId, allowed), allowed ? '已加入交阅范围。' : '已移出交阅范围（仅影响之后新出的副本）。')
}

async function onPreview(caseId: string, name: string) {
  await updateAsync(
    current => buildPreview(current, caseId, name, new Date().toISOString()),
    '预览副本已出具，尚未实交，不能作为实收。',
  )
}

async function onDeliver(caseId: string, name: string) {
  await updateAsync(
    current => deliverReviewCopy(current, caseId, name, new Date().toISOString()),
    '复核副本已实交并冻结。',
  )
}

async function onReplacement(caseId: string, name: string) {
  await updateAsync(
    current => requestReplacementCopy(current, caseId, name, new Date().toISOString()),
    '已按当前获准范围出具新预览，历史实交件不变。',
  )
}

async function onReceipt(event: Event, caseId: string, name: string) {
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  target.value = ''
  if (!file) return
  try {
    const { receipt } = await verifyReviewReceipt(loadDocket(localStorage), await file.text(), name)
    mutate(current => recordReviewReceipt(current, receipt), '复核回执已按实际首件核验登记。')
  } catch (error) {
    notify(error, '复核回执无法核验')
  }
}

function onDownload(copy: ReviewCopy) {
  try {
    downloadJson(copy, `${copy.documentId}-${copy.revision}-${copy.applicant}.json`)
    message.value = copy.state === '预览' ? '下载的是预览副本，不能作为实收。' : '复核副本已下载。'
  } catch (error) {
    notify(error, '副本无法下载')
  }
}

function onCloseCase(caseId: string) {
  mutate(current => closeReviewCase(current, caseId, new Date().toISOString()), '复核办理已办结。')
}

function onFollowUp(request: ReviewRequest) {
  const version = window.prompt('请填写后续材料版本号', `R-follow-${request.applicant}`)
  if (!version) return
  let reference = ''
  try {
    mutate(current => { reference = createReviewFollowUp(current, request.id, version) }, '后续审阅材料已登记，等待审阅。')
    if (reference) emit('open-review', reference)
  } catch (error) {
    notify(error, '后续审阅无法登记')
  }
}
</script>

<style scoped>
.archive-review { max-width: 80rem; }
.hint { color: var(--muted); font-size: 12px; margin: .25rem 0; }
.intake-box, .combine-box { border: 1px dashed #9eafa4; border-radius: 8px; padding: .8rem; margin-block: .8rem; display: grid; gap: .6rem; }
.intake-box label, .inline-form { display: flex; flex-direction: column; gap: .3rem; font-size: 13px; }
.inline-form { flex-direction: row; align-items: center; gap: .5rem; flex-wrap: wrap; }
.request-list, .copy-list { list-style: none; padding: 0; margin: .5rem 0; display: grid; gap: .6rem; }
.request-item, .case-card, .copy-item { border: 1px solid var(--border); border-radius: 8px; padding: .7rem; background: #fff; }
.case-card.closed { opacity: .85; background: #f4f7f4; }
.request-head, .case-head { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; }
.applicant-block { margin-top: .8rem; padding-top: .6rem; border-top: 1px solid #eef2ee; }
.tag { font-size: 12px; padding: 1px 8px; border-radius: 999px; background: #eef2f7; }
.tag-合入 { background: #e3f0ff; color: #1d4ed8; }
.tag-另办 { background: #fef3e2; color: #b45309; }
.tag-待核定 { background: #f1f5f9; color: #475569; }
.tag-done { background: #e2f5e7; color: #166534; }
.tag-preview { background: #f3e8ff; color: #7e22ce; }
.mono { font-family: "IBM Plex Mono", monospace; font-size: 12px; margin: .25rem 0; }
.grant-table { width: 100%; border-collapse: collapse; margin-block: .5rem; font-size: 12px; }
.grant-table th, .grant-table td { border-bottom: 1px solid var(--border); padding: .35rem .4rem; text-align: left; vertical-align: top; }
.check-line { display: flex; gap: .4rem; align-items: center; font-size: 13px; }
</style>
