import {
  copyDigest,
  editionId,
  findDeliveryByReference,
  parseTimestamp,
} from './material-circulation'
import type {
  Copy,
  Docket,
  ReturnedEdit,
  Section,
} from './material-circulation'

/**
 * 归档后转回复核（档案员从原归档接办回传）
 *
 * 设计要点：
 * - 所有数据附加在同一个本地台账 Docket 上，原归档签发件、原回执一律不改，只做读取核对。
 * - 一份原归档可以收到多份回传来件（ReviewRequest），档案员逐件核定“合入一次复核”或“另办”。
 * - 一次复核办理（ReviewCase）面向具体申请人维护获准交阅范围（grants）。
 * - 复核副本（ReviewCopy）先出“预览”，实交后冻结为“已交付”；预览不能作为实收、不能生成回执。
 * - 已实交副本是不可变快照；交阅范围事后调整只影响之后新出的副本，历史首件仍按原摘要核验。
 */

export type ReviewDecision = '待核定' | '合入' | '另办'
export type ReviewCopyState = '预览' | '已交付'

export type ReviewRequest = {
  id: string
  /** 原归档签发件编号（Docket.deliveries 里的 copy.reference） */
  sourceReference: string
  /** 原归档签发件摘要，用于与旧归档件、原回执相互核对 */
  sourceDigest: string
  applicant: string
  sectionId: string
  replacement: string
  receivedAt: string
  decision: ReviewDecision
  caseId: string | null
  /** 申请人实际收到复核副本的时间（实交后填写） */
  deliveredAt: string | null
  /** 由本件来件办出的后续审阅材料编号 */
  followUpReference: string | null
}

export type ReviewCase = {
  id: string
  sourceReference: string
  requestIds: string[]
  /** 申请人 -> 获准交阅的段落编号 */
  grants: Record<string, string[]>
  decisionNote: string
  createdAt: string
  closedAt: string | null
}

export type ReviewReceipt = {
  reference: string
  reviewState: ReviewCopyState
  copyDigest: string
  acknowledgedAt: string
}

export type ReviewDelivery = {
  copyDigest: string
  deliveredAt: string
  receipt?: ReviewReceipt
}

export type ReviewCopy = {
  kind: '复核副本'
  reference: string
  sourceReference: string
  sourceDigest: string
  documentId: string
  revision: string
  counterparty: string
  applicant: string
  sections: Section[]
  grants: string[]
  caseId: string
  requestIds: string[]
  state: ReviewCopyState
  issuedAt: string
  deliveries: ReviewDelivery[]
}

export type ArchiveReviewSummary = {
  sourceReference: string
  requests: ReviewRequest[]
  cases: ReviewCase[]
  copies: ReviewCopy[]
}

function ensureCollections(docket: Docket) {
  docket.reviewRequests ??= []
  docket.reviewCases ??= []
  docket.reviewCopies ??= []
}

function text(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    throw new Error(`${label}需要填写，且最多 ${maximum} 个字符`)
  }
  return value.trim()
}

export function findRequest(docket: Docket, requestId: string): ReviewRequest {
  const request = docket.reviewRequests?.find(item => item.id === requestId)
  if (!request) throw new Error('复核来件不存在，请重新打开原归档核对')
  return request
}

export function findCase(docket: Docket, caseId: string): ReviewCase {
  const reviewCase = docket.reviewCases?.find(item => item.id === caseId)
  if (!reviewCase) throw new Error('复核办理不存在，请重新打开原归档核对')
  return reviewCase
}

function findSourceDelivery(docket: Docket, sourceReference: string) {
  const delivery = findDeliveryByReference(docket, sourceReference)
  if (!delivery.archivedAt) throw new Error('只有已归档签发件才能从原归档接回复核来件')
  return delivery
}

function requestSignature(sourceReference: string, applicant: string, sectionId: string, replacement: string) {
  return [sourceReference, applicant, sectionId, replacement].join('|')
}

/**
 * 载入一份修订回传并挂到原归档上。回传可以针对原签发件，也可以针对该原档派生且已实交的复核副本。
 * 同一申请人、同一段落、同一修订内容重复提交（含两个窗口同时提交）只回到同一条来件。
 */
export async function intakeReviewRequest(docket: Docket, edit: ReturnedEdit, date: string): Promise<ReviewRequest> {
  ensureCollections(docket)
  const applicant = text(edit.applicant, '回传申请人', 120)

  let sourceReference = ''
  let sourceDigest = ''
  const direct = docket.deliveries.find(item => item.copy.reference === edit.reference)
  if (direct) {
    if (edit.copyDigest !== await copyDigest(direct.copy)) throw new Error('修订回传摘要与原归档签发件不匹配')
    sourceReference = direct.copy.reference
    sourceDigest = edit.copyDigest
  } else {
    // 先按编号定位已实交复核副本，再核对摘要，便于识别“同件但内容被改动”的回传
    const derived = docket.reviewCopies?.find(copy =>
      copy.reference === edit.reference && copy.state === '已交付')
    if (!derived) throw new Error('回传不是针对本台账内已实交的归档件或复核副本，无法接办')
    const knownDigest = derived.deliveries.some(delivery => delivery.copyDigest === edit.copyDigest)
    if (!knownDigest) throw new Error('修订回传摘要与实际交付的复核副本不匹配')
    sourceReference = derived.sourceReference
    sourceDigest = derived.sourceDigest
  }

  const source = findSourceDelivery(docket, sourceReference)
  if (sourceDigest !== await copyDigest(source.copy)) throw new Error('原归档摘要与来件记录不一致，请核对原文件')

  const signature = requestSignature(sourceReference, applicant, edit.sectionId, edit.replacement)
  const known = docket.reviewRequests!.find(item =>
    requestSignature(item.sourceReference, item.applicant, item.sectionId, item.replacement) === signature)
  if (known) return known

  const request: ReviewRequest = {
    id: `RR-${docket.reviewRequests!.length + 1}`,
    sourceReference,
    sourceDigest,
    applicant,
    sectionId: edit.sectionId,
    replacement: edit.replacement,
    receivedAt: parseTimestamp(date),
    decision: '待核定',
    caseId: null,
    deliveredAt: null,
    followUpReference: null,
  }
  docket.reviewRequests!.push(request)
  return request
}

function requestsOf(docket: Docket, caseItem: ReviewCase): ReviewRequest[] {
  return caseItem.requestIds.map(id => findRequest(docket, id))
}

function nextCaseId(docket: Docket): string {
  return `RC-${(docket.reviewCases?.length ?? 0) + 1}`
}

function nextReviewEdition(docket: Docket, sourceReference: string): string {
  const max = (docket.reviewCopies ?? [])
    .filter(copy => copy.sourceReference === sourceReference)
    .reduce((highest, copy) => {
      const match = /^RV(\d+)$/.exec(copy.revision)
      return match ? Math.max(highest, Number(match[1])) : highest
    }, 0)
  return `RV${max + 1}`
}

/**
 * 从原归档开一次复核办理。
 * 多份来件一起开案即“合入一次复核”；单件开案、其余来件另行开案即“另办”。
 */
export function openReviewCase(docket: Docket, sourceReference: string, requestIds: string[], note: string, date: string): ReviewCase {
  ensureCollections(docket)
  const source = findSourceDelivery(docket, sourceReference)
  if (!requestIds.length || requestIds.length > 50) throw new Error('请选择本次复核要办理的来件')
  const uniqueIds = [...new Set(requestIds)]
  const requests = uniqueIds.map(id => findRequest(docket, id))
  if (requests.some(request => request.sourceReference !== sourceReference)) {
    throw new Error('不能把不同原归档的来件放进同一次复核')
  }
  if (requests.some(request => request.caseId)) throw new Error('有来件已经纳入复核办理，请打开原办理记录')

  const combined = uniqueIds.length > 1
  const grants: Record<string, string[]> = {}
  for (const request of requests) {
    // 默认交阅范围为原签发件的全部对方可阅段落；档案员可再收窄
    grants[request.applicant] = source.copy.sections.map(section => section.id)
    request.decision = combined ? '合入' : '另办'
  }

  const reviewCase: ReviewCase = {
    id: nextCaseId(docket),
    sourceReference,
    requestIds: uniqueIds,
    grants,
    decisionNote: text(note, '复核说明', 1000),
    createdAt: parseTimestamp(date),
    closedAt: null,
  }
  docket.reviewCases!.push(reviewCase)
  for (const request of requests) request.caseId = reviewCase.id
  return reviewCase
}

/** 把一份待核定来件合入已有复核（同一原归档）。 */
export function foldRequest(docket: Docket, requestId: string, caseId: string): ReviewCase {
  const request = findRequest(docket, requestId)
  if (request.caseId) throw new Error('该来件已有复核办理记录')
  const reviewCase = findCase(docket, caseId)
  if (reviewCase.closedAt) throw new Error('该次复核已办结，不能再合入来件')
  if (request.sourceReference !== reviewCase.sourceReference) {
    throw new Error('只能合入同一原归档的复核办理')
  }
  const source = findSourceDelivery(docket, reviewCase.sourceReference)
  request.decision = '合入'
  request.caseId = reviewCase.id
  reviewCase.requestIds.push(request.id)
  reviewCase.grants[request.applicant] ??= source.copy.sections.map(section => section.id)
  return reviewCase
}

/** 把来件从合办里改为另办：为它单独开一次复核。 */
export function separateRequest(docket: Docket, requestId: string, note: string, date: string): ReviewCase {
  const request = findRequest(docket, requestId)
  if (!request.caseId) throw new Error('该来件还没有纳入任何复核办理')
  const current = findCase(docket, request.caseId)
  current.requestIds = current.requestIds.filter(id => id !== request.id)
  request.caseId = null
  // openReviewCase 对单件开案会标记为“另办”，这里不再先退回“待核定”
  return openReviewCase(docket, request.sourceReference, [request.id], note, date)
}

/**
 * 调整某申请人在某次复核里的交阅范围。
 * 已实交副本为冻结快照，不受影响；调整只作用于之后新出的副本。
 * 来件申请的段落（相应地点）不得撤下，保证申请人能收到获准地点。
 */
export function setGrant(docket: Docket, caseId: string, applicant: string, sectionId: string, allowed: boolean): ReviewCase {
  const reviewCase = findCase(docket, caseId)
  const source = findSourceDelivery(docket, reviewCase.sourceReference)
  if (!source.copy.sections.some(section => section.id === sectionId)) {
    throw new Error('原签发件没有这个段落，无法设置交阅范围')
  }
  const granted = new Set(reviewCase.grants[applicant] ?? [])
  const ownRequests = requestsOf(docket, reviewCase).filter(request => request.applicant === applicant)
  if (!ownRequests.length) throw new Error('该申请人不在本次复核范围内')
  if (!allowed && ownRequests.some(request => request.sectionId === sectionId)) {
    throw new Error('来件申请的段落必须保留交阅，不能撤下获准地点')
  }
  if (allowed) granted.add(sectionId)
  else granted.delete(sectionId)
  reviewCase.grants[applicant] = source.copy.sections.map(section => section.id).filter(id => granted.has(id))
  return reviewCase
}

function buildSections(docket: Docket, reviewCase: ReviewCase, applicant: string): Section[] {
  const source = findSourceDelivery(docket, reviewCase.sourceReference)
  const allowed = new Set(reviewCase.grants[applicant] ?? [])
  const replacements = new Map(
    requestsOf(docket, reviewCase)
      .filter(request => request.applicant === applicant)
      .map(request => [request.sectionId, request.replacement]),
  )
  return source.copy.sections
    .filter(section => allowed.has(section.id))
    .map(section => ({
      id: section.id,
      format: section.format,
      scope: '对方可阅' as const,
      text: replacements.get(section.id) ?? section.text,
    }))
}

function assertDeliverable(docket: Docket, reviewCase: ReviewCase, applicant: string, sections: Section[]) {
  if (!sections.length) throw new Error('获准交阅范围为空，不能出具复核副本')
  const grantedIds = new Set(sections.map(section => section.id))
  const missing = requestsOf(docket, reviewCase)
    .filter(request => request.applicant === applicant)
    .filter(request => !grantedIds.has(request.sectionId))
  if (missing.length) throw new Error('获准交阅范围需要包含来件申请的段落')
}

function toPlainCopy(copy: ReviewCopy): Copy {
  return {
    reference: copy.reference,
    documentId: copy.documentId,
    revision: copy.revision,
    counterparty: copy.counterparty,
    sections: copy.sections,
    issuedAt: copy.issuedAt,
  }
}

/** 出具/刷新预览副本。预览不落成交，不生成回执。 */
export async function buildPreview(docket: Docket, caseId: string, applicant: string, date: string): Promise<ReviewCopy> {
  ensureCollections(docket)
  const reviewCase = findCase(docket, caseId)
  const source = findSourceDelivery(docket, reviewCase.sourceReference)
  const sections = buildSections(docket, reviewCase, applicant)
  assertDeliverable(docket, reviewCase, applicant, sections)

  const existing = docket.reviewCopies!.find(copy =>
    copy.caseId === caseId && copy.applicant === applicant && copy.state === '预览')
  if (existing) {
    existing.sections = sections
    existing.grants = sections.map(section => section.id)
    existing.requestIds = reviewCase.requestIds.filter(id => findRequest(docket, id).applicant === applicant)
    existing.issuedAt = parseTimestamp(date)
    return existing
  }

  const edition = nextReviewEdition(docket, reviewCase.sourceReference)
  const copy: ReviewCopy = {
    kind: '复核副本',
    reference: `${source.copy.documentId}/${edition}`,
    sourceReference: reviewCase.sourceReference,
    sourceDigest: await copyDigest(source.copy),
    documentId: source.copy.documentId,
    revision: edition,
    counterparty: source.copy.counterparty,
    applicant,
    sections,
    grants: sections.map(section => section.id),
    caseId,
    requestIds: reviewCase.requestIds.filter(id => findRequest(docket, id).applicant === applicant),
    state: '预览',
    issuedAt: parseTimestamp(date),
    deliveries: [],
  }
  docket.reviewCopies!.push(copy)
  return copy
}

/** 实交预览副本：冻结内容、登记实交记录，并在来件上记下实际收件时间。 */
export async function deliverReviewCopy(docket: Docket, caseId: string, applicant: string, date: string): Promise<ReviewCopy> {
  const reviewCase = findCase(docket, caseId)
  let copy = docket.reviewCopies?.find(item =>
    item.caseId === caseId && item.applicant === applicant && item.state === '预览')
  if (!copy) copy = await buildPreview(docket, caseId, applicant, date)
  const deliveredAt = parseTimestamp(date)
  if (deliveredAt < parseTimestamp(copy.issuedAt)) throw new Error('实交时间早于副本出具时间')
  const digest = await copyDigest(toPlainCopy(copy))
  copy.state = '已交付'
  copy.deliveries.push({ copyDigest: digest, deliveredAt })
  for (const request of requestsOf(docket, reviewCase).filter(request => request.applicant === applicant)) {
    request.deliveredAt = deliveredAt
  }
  return copy
}

/** 已实交过的申请人再请求一份：按当前获准范围出新预览，历史已交件保持不变。 */
export async function requestReplacementCopy(docket: Docket, caseId: string, applicant: string, date: string): Promise<ReviewCopy> {
  const reviewCase = findCase(docket, caseId)
  const hasDelivered = docket.reviewCopies?.some(copy =>
    copy.caseId === caseId && copy.applicant === applicant && copy.state === '已交付')
  if (!hasDelivered) throw new Error('该申请人还没有实交记录，首件请直接出具并实交')
  return buildPreview(docket, caseId, applicant, date)
}

export async function reviewCopyDigest(copy: ReviewCopy): Promise<string> {
  return copyDigest(toPlainCopy(copy))
}

export async function makeReviewReceipt(copy: ReviewCopy, date: string): Promise<ReviewReceipt> {
  if (copy.state !== '已交付') throw new Error('预览副本不能作为实收，请先实交')
  return {
    reference: copy.reference,
    reviewState: copy.state,
    copyDigest: await reviewCopyDigest(copy),
    acknowledgedAt: parseTimestamp(date),
  }
}

/** 核对复核副本回执：只认真实首件/实交件，预览回执一律拒绝。可限定应归属的申请人。 */
export async function verifyReviewReceipt(
  docket: Docket,
  input: string,
  expectedApplicant?: string,
): Promise<{ receipt: ReviewReceipt; copy: ReviewCopy }> {
  const raw = JSON.parse(input) as Record<string, unknown>
  if (raw.reviewState !== '已交付') throw new Error('预览不是实收，不能登记回执')
  const reference = text(raw.reference, '回执编号', 120)
  const copy = docket.reviewCopies?.find(item => item.reference === reference && item.state === '已交付')
  if (!copy) throw new Error('找不到对应的已实交复核副本')
  if (expectedApplicant && copy.applicant !== expectedApplicant) {
    throw new Error('回执申请人与当前复核办理不一致，不能登记到他人名下')
  }
  const digest = await reviewCopyDigest(copy)
  if (raw.copyDigest !== digest) throw new Error('回执与实际交付的复核副本不匹配')
  const acknowledgedAt = parseTimestamp(raw.acknowledgedAt)
  const firstDelivery = copy.deliveries[0]
  if (!firstDelivery || firstDelivery.copyDigest !== digest) throw new Error('该副本没有对应的实交记录')
  if (acknowledgedAt < firstDelivery.deliveredAt) throw new Error('收件时间早于实交时间')
  return { receipt: { reference, reviewState: '已交付', copyDigest: digest, acknowledgedAt }, copy }
}

export function recordReviewReceipt(docket: Docket, receipt: ReviewReceipt): ReviewDelivery {
  const copy = docket.reviewCopies?.find(item => item.reference === receipt.reference)
  if (!copy || copy.state !== '已交付') throw new Error('只有已实交的复核副本能登记回执')
  const delivery = copy.deliveries.find(item => item.copyDigest === receipt.copyDigest)
  if (!delivery) throw new Error('实交记录与回执不一致')
  if (delivery.receipt) {
    if (delivery.receipt.acknowledgedAt !== receipt.acknowledgedAt) throw new Error('该实交件已登记回执')
    return delivery
  }
  delivery.receipt = receipt
  return delivery
}

/**
 * 用申请人自己实交复核件上的修订办出后续审阅材料。
 * 只能带入该申请人自己的来件修订，不能接触同案其他申请人的内容。
 */
export function createReviewFollowUp(docket: Docket, requestId: string, version: string): string {
  const request = findRequest(docket, requestId)
  if (!request.deliveredAt) throw new Error('申请人尚未实际收到复核副本，不能办后续审阅')
  const original = docket.reviews.find(review =>
    `${review.packet.documentId}/${review.packet.revision}` === request.sourceReference)
  if (!original) throw new Error('原归档审阅材料无法找到')

  const edition = editionId(version, '后续材料版本')
  const packet = {
    ...original.packet,
    revision: edition,
    sections: original.packet.sections.map(section =>
      section.id === request.sectionId && section.scope === '对方可阅'
        ? { ...section, text: request.replacement }
        : section),
  }
  const key = `${packet.documentId}/${packet.revision}`
  if (docket.reviews.some(review => `${review.packet.documentId}/${review.packet.revision}` === key)) {
    throw new Error('同一合同和版本已经登记，请打开原审阅记录')
  }
  docket.reviews.push({ packet, state: '待审阅', reason: '' })
  request.followUpReference = key
  return key
}

export function closeReviewCase(docket: Docket, caseId: string, date: string): ReviewCase {
  const reviewCase = findCase(docket, caseId)
  reviewCase.closedAt = parseTimestamp(date)
  return reviewCase
}

/** 按原归档号汇总全部来件、合入/另办决定、复核副本与实交记录。 */
export function archiveReviewSummary(docket: Docket, sourceReference: string): ArchiveReviewSummary {
  return {
    sourceReference,
    requests: docket.reviewRequests?.filter(request => request.sourceReference === sourceReference) ?? [],
    cases: docket.reviewCases?.filter(reviewCase => reviewCase.sourceReference === sourceReference) ?? [],
    copies: docket.reviewCopies?.filter(copy => copy.sourceReference === sourceReference) ?? [],
  }
}

export function listArchivedSources(docket: Docket): string[] {
  return docket.deliveries.filter(delivery => delivery.archivedAt).map(delivery => delivery.copy.reference)
}

const reviewFormats = ['正文', '强调', '重点', '删除线'] as const

function readReviewFile(input: string, label: string): Record<string, unknown> {
  let raw: unknown
  try {
    raw = JSON.parse(input)
  } catch {
    throw new Error(`${label}需要使用 JSON 格式`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${label}无效`)
  return raw as Record<string, unknown>
}

/**
 * 打开一份复核副本文件。预览与已交付都能打开查阅，
 * 但只有已交付副本允许生成回执或回传修订（见 makeReviewReceipt / makeReviewEdit）。
 */
export function readReviewCopyFile(input: string): ReviewCopy {
  const raw = readReviewFile(input, '复核副本')
  if (raw.kind !== '复核副本') throw new Error('该文件不是复核副本')
  const state = raw.state === '预览' || raw.state === '已交付' ? raw.state : null
  if (!state) throw new Error('复核副本状态无效')
  if (!Array.isArray(raw.sections) || !raw.sections.length) throw new Error('复核副本缺少获准交阅正文')
  const sections: Section[] = raw.sections.map((value: unknown): Section => {
    const item = value as Record<string, unknown>
    const id = text(item.id, '段落编号', 48)
    const format = reviewFormats.find(candidate => candidate === item.format)
    if (!format) throw new Error(`段落 ${id} 的格式无效`)
    // 复核副本只含获准交阅正文，不应夹带内部段落
    if (item.scope !== '对方可阅') throw new Error('复核副本只能包含获准交阅正文')
    return { id, format, scope: '对方可阅', text: text(item.text, '段落正文', 2000) }
  })
  return {
    kind: '复核副本',
    reference: text(raw.reference, '复核编号', 120),
    sourceReference: text(raw.sourceReference, '原归档号', 120),
    sourceDigest: text(raw.sourceDigest, '原归档摘要', 128),
    documentId: text(raw.documentId, '合同编号', 48),
    revision: text(raw.revision, '材料版本', 48),
    counterparty: text(raw.counterparty, '交付对象', 120),
    applicant: text(raw.applicant, '申请人', 120),
    sections,
    grants: Array.isArray(raw.grants) ? raw.grants.map(value => text(value, '交阅段落', 48)) : [],
    caseId: text(raw.caseId, '复核办理号', 48),
    requestIds: Array.isArray(raw.requestIds) ? raw.requestIds.map(value => text(value, '来件号', 48)) : [],
    state,
    issuedAt: parseTimestamp(raw.issuedAt),
    deliveries: [],
  }
}

/** 收件人在查验页针对复核副本制作回传（必须已实交，并填写申请人）。 */
export async function makeReviewEdit(copy: ReviewCopy, sectionId: string, replacement: string, applicant: string): Promise<ReturnedEdit> {
  if (copy.state !== '已交付') throw new Error('预览副本不能回传修订，请等待实际交付')
  const name = text(applicant, '回传申请人', 120)
  if (!copy.sections.some(section => section.id === sectionId)) throw new Error('复核副本里没有这个段落')
  const plain: Copy = {
    reference: copy.reference,
    documentId: copy.documentId,
    revision: copy.revision,
    counterparty: copy.counterparty,
    sections: copy.sections,
    issuedAt: copy.issuedAt,
  }
  return {
    reference: copy.reference,
    copyDigest: await copyDigest(plain),
    sectionId: editionId(sectionId, '回传段落'),
    replacement: text(replacement, '拟改正文', 2000),
    applicant: name,
  }
}
