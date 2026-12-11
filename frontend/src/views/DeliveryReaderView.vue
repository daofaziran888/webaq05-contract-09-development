<template>
  <section class="page">
    <div class="page-head"><h2>交付件查验</h2></div>
    <label>选择合同交付件 / 复核副本 <input type="file" accept="application/json,.json" @change="openCopy" /></label>
    <label class="reader-field">选择合同交接包 <input type="file" accept="application/json,.json" @change="openDispatch" /></label>
    <label v-if="bundle.length" class="reader-field">交接包内的签发件
      <select v-model="reference" @change="selectDispatchCopy">
        <option value="">请选择签发件</option>
        <option v-for="item in bundle" :key="item.reference" :value="item.reference">{{ item.reference }}</option>
      </select>
    </label>
    <p v-if="message" role="status">{{ message }}</p>

    <!-- 普通签发件 -->
    <article v-if="copy" aria-label="收到的交付件">
      <h3>{{ copy.reference }}</h3>
      <p>交付对象 {{ copy.counterparty }}</p>
      <ContractSections :sections="copy.sections" />
      <button class="btn primary" type="button" :disabled="busy" @click="confirm">下载收件回执</button>
      <form class="reply-form" @submit.prevent="returnEdit">
        <h4>回传修订</h4>
        <label>回传申请人 <input v-model="applicant" required maxlength="120" placeholder="实际提交回传的申请人" /></label>
        <label>拟修改段落
          <select v-model="sectionId" required>
            <option value="">请选择段落</option>
            <option v-for="section in copy.sections" :key="section.id" :value="section.id">{{ section.id }}</option>
          </select>
        </label>
        <label>拟改正文 <textarea v-model="replacement" rows="3" required maxlength="2000" /></label>
        <button class="btn" type="submit" :disabled="busy">下载修订回传</button>
      </form>
    </article>

    <!-- 复核副本 -->
    <article v-if="reviewCopy" aria-label="收到的复核副本">
      <h3>{{ reviewCopy.kind }} · {{ reviewCopy.reference }}</h3>
      <p>原归档号 {{ reviewCopy.sourceReference }} · 申请人 {{ reviewCopy.applicant }} · 交付对象 {{ reviewCopy.counterparty }}</p>
      <p v-if="reviewCopy.state === '预览'" class="preview-warn" role="status">
        这是预览副本，尚未实交，不能作为实收，也不能据此回执或回传修订。
      </p>
      <ContractSections :sections="reviewCopy.sections" />
      <button
        class="btn primary"
        type="button"
        :disabled="busy || reviewCopy.state !== '已交付'"
        :title="reviewCopy.state === '预览' ? '预览副本不能生成回执' : ''"
        @click="confirmReview"
      >下载复核回执</button>
      <form class="reply-form" @submit.prevent="returnReviewEdit">
        <h4>回传修订（仅限已实交副本）</h4>
        <label>回传申请人 <input v-model="reviewApplicant" required maxlength="120" :placeholder="`默认：${reviewCopy.applicant}`" /></label>
        <label>拟修改段落
          <select v-model="reviewSectionId" required :disabled="reviewCopy.state !== '已交付'">
            <option value="">请选择段落</option>
            <option v-for="section in reviewCopy.sections" :key="section.id" :value="section.id">{{ section.id }}</option>
          </select>
        </label>
        <label>拟改正文 <textarea v-model="reviewReplacement" rows="3" required maxlength="2000" :disabled="reviewCopy.state !== '已交付'" /></label>
        <button class="btn" type="submit" :disabled="busy || reviewCopy.state !== '已交付'">下载复核修订回传</button>
      </form>
    </article>
  </section>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import ContractSections from '@/components/ContractSections.vue'
import {
  downloadJson,
  makeReceipt,
  makeReturnedEdit,
  readCopy,
  readDispatchFile,
} from '@/domain/material-circulation'
import { makeReviewEdit, makeReviewReceipt, readReviewCopyFile } from '@/domain/archive-review'
import type { Copy } from '@/domain/material-circulation'
import type { ReviewCopy } from '@/domain/archive-review'

const copy = ref<Copy | null>(null)
const reviewCopy = ref<ReviewCopy | null>(null)
const message = ref('')
const bundle = ref<Copy[]>([])
const reference = ref('')
const busy = ref(false)
const sectionId = ref('')
const replacement = ref('')
const applicant = ref('')
const reviewSectionId = ref('')
const reviewReplacement = ref('')
const reviewApplicant = ref('')
let selection = 0

function resetCopy() {
  copy.value = null
  reviewCopy.value = null
  sectionId.value = ''
  replacement.value = ''
  applicant.value = ''
  reviewSectionId.value = ''
  reviewReplacement.value = ''
  reviewApplicant.value = ''
  message.value = ''
}

function selectDispatchCopy() {
  selection++
  resetCopy()
  copy.value = bundle.value.find(item => item.reference === reference.value) ?? null
}

async function openDispatch(event: Event) {
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  if (!file) return
  const request = ++selection
  resetCopy()
  bundle.value = []
  reference.value = ''
  target.value = ''
  try {
    if (file.size > 2 * 1024 * 1024) throw new Error('交接包超过 2 MiB')
    const received = readDispatchFile(await file.text())
    if (request === selection) {
      bundle.value = received.copies
      message.value = `交接批次 ${received.batch}：${received.copies.length} 份签发件。`
    }
  } catch (error) {
    if (request === selection) message.value = error instanceof Error ? error.message : '交接包无法打开'
  }
}

async function openCopy(event: Event) {
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  if (!file) return
  const request = ++selection
  resetCopy()
  bundle.value = []
  reference.value = ''
  target.value = ''
  try {
    if (file.size > 256 * 1024) throw new Error('交付件文件超过 256 KiB')
    const text = await file.text()
    // 复核副本带 kind 标识；其余按普通签发件解析
    if (text.includes('"复核副本"') || text.includes('"kind":"复核副本"')) {
      const received = readReviewCopyFile(text)
      if (request === selection) {
        reviewCopy.value = received
        reviewApplicant.value = received.applicant
        message.value = received.state === '预览'
          ? '打开的是预览副本，不能作为实收。'
          : `已实交复核副本，原归档号 ${received.sourceReference}。`
      }
      return
    }
    const received = readCopy(text)
    if (request === selection) copy.value = received
  } catch (error) {
    if (request === selection) message.value = error instanceof Error ? error.message : '交付件无法读取'
  }
}

async function confirm() {
  const selected = copy.value
  if (!selected || busy.value) return
  const request = selection
  busy.value = true
  try {
    const receipt = await makeReceipt(selected)
    if (request === selection) {
      downloadJson(receipt, `${selected.documentId}-${selected.revision}-receipt.json`)
      message.value = '收件回执已生成。'
    }
  } catch (error) {
    if (request === selection) message.value = error instanceof Error ? error.message : '收件回执无法生成'
  } finally {
    busy.value = false
  }
}

async function confirmReview() {
  const selected = reviewCopy.value
  if (!selected || busy.value || selected.state !== '已交付') return
  const request = selection
  busy.value = true
  try {
    const receipt = await makeReviewReceipt(selected, new Date().toISOString())
    if (request === selection) {
      downloadJson(receipt, `${selected.documentId}-${selected.revision}-receipt.json`)
      message.value = '复核回执已生成。'
    }
  } catch (error) {
    if (request === selection) message.value = error instanceof Error ? error.message : '复核回执无法生成'
  } finally {
    busy.value = false
  }
}

async function returnEdit() {
  const selected = copy.value
  if (!selected || busy.value) return
  const request = selection
  busy.value = true
  try {
    const edit = await makeReturnedEdit(selected, sectionId.value, replacement.value, applicant.value)
    if (request === selection) {
      downloadJson(edit, `${selected.documentId}-${selected.revision}-edit.json`)
      message.value = '修订回传已生成。'
    }
  } catch (error) {
    if (request === selection) message.value = error instanceof Error ? error.message : '修订回传无法生成'
  } finally {
    busy.value = false
  }
}

async function returnReviewEdit() {
  const selected = reviewCopy.value
  if (!selected || busy.value || selected.state !== '已交付') return
  const request = selection
  busy.value = true
  try {
    const edit = await makeReviewEdit(selected, reviewSectionId.value, reviewReplacement.value, reviewApplicant.value)
    if (request === selection) {
      downloadJson(edit, `${selected.documentId}-${selected.revision}-edit.json`)
      message.value = '复核修订回传已生成。'
    }
  } catch (error) {
    if (request === selection) message.value = error instanceof Error ? error.message : '复核修订回传无法生成'
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
.reader-field { display: block; margin-block: .65rem; }
.reply-form { margin-block: 1rem; }
.reply-form label { display: grid; gap: .35rem; max-width: 40rem; margin-block: .65rem; }
.reply-form textarea, .reply-form select, .reply-form input { font: inherit; padding: .4rem; }
.preview-warn { padding: .6rem .8rem; background: #f3e8ff; color: #7e22ce; border-radius: 6px; }
</style>
