export const formats = ['正文', '强调', '重点', '删除线'] as const
export const scopes = ['对方可阅', '仅供经办'] as const
export const storageKey = 'contract-review-desk:circulation:v1'
const maxIntakeSize = 256 * 1024

export type Format = (typeof formats)[number]
export type Scope = (typeof scopes)[number]
export type Section = { id: string; text: string; format: Format; scope: Scope }
export type Packet = {
  documentId: string
  revision: string
  counterparty: string
  sections: Section[]
}
export type Review = { packet: Packet; state: '待审阅' | '已签发' | '已退回'; reason: string }
export type Copy = {
  reference: string
  documentId: string
  revision: string
  counterparty: string
  sections: Section[]
  issuedAt: string
}
export type Receipt = { reference: string; copyDigest: string; acknowledgedAt: string }
export type Delivery = { copy: Copy; acknowledgedAt: string | null; archivedAt: string | null; receipt?: Receipt }
export type ReturnedEdit = {
  reference: string
  copyDigest: string
  sectionId: string
  replacement: string
  applicant?: string
}
export type ReplyRecord = { edit: ReturnedEdit; nextReference: string | null }
export type Dispatch = {
  id: string
  recipient: string
  references: string[]
  createdAt: string
}
export type Docket = {
  reviews: Review[]
  deliveries: Delivery[]
  replies: ReplyRecord[]
  dispatches: Dispatch[]
  reviewRequests?: import('./archive-review').ReviewRequest[]
  reviewCases?: import('./archive-review').ReviewCase[]
  reviewCopies?: import('./archive-review').ReviewCopy[]
}

export function emptyDocket(): Docket {
  return { reviews: [], deliveries: [], replies: [], dispatches: [], reviewRequests: [], reviewCases: [], reviewCopies: [] }
}

export const samplePacket: Packet = {
  documentId: 'HT-041', revision: 'R1', counterparty: '北岭设备合作方',
  sections: [
    { id: 'delivery', text: '验收件周五 16 时交接', format: '重点', scope: '对方可阅' },
    { id: 'legal-note', text: '经办律师另行确认备用验收人', format: '强调', scope: '仅供经办' },
  ],
}

function text(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    throw new Error(`${label}需要填写，且最多 ${maximum} 个字符`)
  }
  return value.trim()
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}无效`)
  return value as Record<string, unknown>
}

export function editionId(value: unknown, label: string): string {
  const id = text(value, label, 48)
  if (!/^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/.test(id)) throw new Error(`${label}只能使用字母、数字、点、连字符和下划线`)
  return id
}

function parseDocument(input: string, label: string, maxSize = maxIntakeSize): Record<string, unknown> {
  if (new TextEncoder().encode(input).length > maxSize) throw new Error(`${label}超过 ${maxSize / 1024} KiB`)
  let value: unknown
  try {
    value = JSON.parse(input)
  } catch {
    throw new Error(`${label}需要使用 JSON 格式`)
  }
  return record(value, label)
}

export function readPacket(input: string): Packet {
  return parsePacket(parseDocument(input, '收件材料'))
}

function parsePacket(raw: Record<string, unknown>): Packet {
  if (!Array.isArray(raw.sections) || !raw.sections.length || raw.sections.length > 100) {
    throw new Error('材料需要包含 1 至 100 段内容')
  }
  const known = new Set<string>()
  const sections = raw.sections.map((value: unknown, index: number): Section => {
    const item = record(value, `第 ${index + 1} 段`)
    const id = editionId(item.id, '段落编号')
    if (known.has(id)) throw new Error(`段落编号重复：${id}`)
    known.add(id)
    const format = formats.find(candidate => candidate === item.format)
    const scope = scopes.find(candidate => candidate === item.scope)
    if (!format || !scope) throw new Error(`段落 ${id} 的格式或阅览范围无效`)
    return { id, format, scope, text: text(item.text, '段落正文', 2000) }
  })
  return {
    documentId: editionId(raw.documentId, '合同编号'),
    revision: editionId(raw.revision, '材料版本'),
    counterparty: text(raw.counterparty, '交付对象', 120),
    sections,
  }
}

export function packetKey(packet: Packet): string {
  return `${packet.documentId}/${packet.revision}`
}

export function counterpartySections(packet: Packet): Section[] {
  return packet.sections.filter(section => section.scope === '对方可阅')
}

export function loadDocket(storage: Storage): Docket {
  const saved = storage.getItem(storageKey)
  if (!saved) return emptyDocket()
  const docket = JSON.parse(saved) as Docket
  return {
    ...docket,
    replies: docket.replies ?? [],
    dispatches: docket.dispatches ?? [],
    reviewRequests: docket.reviewRequests ?? [],
    reviewCases: docket.reviewCases ?? [],
    reviewCopies: docket.reviewCopies ?? [],
  }
}

export function updateDocket(storage: Storage, change: (current: Docket) => void): Docket {
  const current = loadDocket(storage)
  change(current)
  storage.setItem(storageKey, JSON.stringify(current))
  return current
}

export function register(docket: Docket, packet: Packet) {
  if (docket.reviews.some(review => packetKey(review.packet) === packetKey(packet))) {
    throw new Error('同一合同和版本已经登记，请打开原审阅记录')
  }
  docket.reviews.push({ packet, state: '待审阅', reason: '' })
}

export function issue(docket: Docket, key: string, date: string) {
  const review = pendingReview(docket, key)
  const { documentId, revision, counterparty } = review.packet
  const sections = counterpartySections(review.packet)
  if (!sections.length) throw new Error('材料没有可交付正文，无法签发')
  const copy = { reference: key, documentId, revision, counterparty, sections, issuedAt: date }
  docket.deliveries.push({ copy, acknowledgedAt: null, archivedAt: null })
  review.state = '已签发'
}

export function returnForChange(docket: Docket, key: string, reason: string) {
  const review = pendingReview(docket, key)
  review.reason = text(reason, '退回原因', 1000)
  review.state = '已退回'
}

function pendingReview(docket: Docket, key: string): Review {
  const review = docket.reviews.find(item => packetKey(item.packet) === key)
  if (!review || review.state !== '待审阅') throw new Error('这份材料已办结，请重新打开记录核对')
  return review
}

export function acknowledge(docket: Docket, reference: string, date: string) {
  const delivery = findDelivery(docket, reference)
  if (!delivery.acknowledgedAt) delivery.acknowledgedAt = date
}

export function archiveCopy(docket: Docket, reference: string, date: string) {
  const delivery = findDelivery(docket, reference)
  if (!delivery.acknowledgedAt) throw new Error('请先登记收件回执')
  if (!delivery.archivedAt) delivery.archivedAt = date
}

function findDelivery(docket: Docket, reference: string): Delivery {
  const delivery = docket.deliveries.find(item => item.copy.reference === reference)
  if (!delivery) throw new Error('请先选中要办理的签发件')
  return delivery
}

export function findDeliveryByReference(docket: Docket, reference: string): Delivery {
  return findDelivery(docket, reference)
}

function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new Error('签发或收件时间无效')
  }
  const date = new Date(value)
  if (!Number.isFinite(date.valueOf()) || date.toISOString() !== value) throw new Error('签发或收件时间无效')
  return value
}

export { timestamp as parseTimestamp }

export function readCopy(input: string): Copy {
  const raw = parseDocument(input, '交付件')
  const { documentId, revision, counterparty, sections } = parsePacket(raw)
  const reference = `${documentId}/${revision}`
  if (raw.reference !== reference || sections.some(section => section.scope !== '对方可阅')) {
    throw new Error('该文件无法作为交付件查阅')
  }
  return { reference, documentId, revision, counterparty, sections, issuedAt: timestamp(raw.issuedAt) }
}

export async function makeReceipt(copy: Copy): Promise<Receipt> {
  return { reference: copy.reference, copyDigest: await copyDigest(copy), acknowledgedAt: new Date().toISOString() }
}

export async function verifyReceipt(input: string, copy: Copy): Promise<Receipt> {
  const raw = parseDocument(input, '收件回执')
  const digest = await copyDigest(copy)
  if (raw.reference !== copy.reference || raw.copyDigest !== digest) throw new Error('该回执与选中的签发件不匹配')
  const acknowledgedAt = timestamp(raw.acknowledgedAt)
  if (acknowledgedAt < copy.issuedAt) throw new Error('收件时间早于签发时间')
  return { reference: copy.reference, copyDigest: digest, acknowledgedAt }
}

export async function copyDigest(copy: Copy): Promise<string> {
  const stable = readCopy(JSON.stringify(copy))
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(stable)))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function recordReceipt(docket: Docket, receipt: Receipt) {
  const delivery = findDelivery(docket, receipt.reference)
  if (delivery.archivedAt) throw new Error('该签发件已经归档')
  if (delivery.receipt) {
    if (delivery.receipt.acknowledgedAt !== receipt.acknowledgedAt) throw new Error('该签发件已有收件回执')
    return
  }
  delivery.receipt = receipt
  delivery.acknowledgedAt = receipt.acknowledgedAt
}

function replyFields(copy: Copy, sectionId: unknown, replacement: unknown) {
  const id = editionId(sectionId, '回传段落')
  if (!copy.sections.some(section => section.id === id)) throw new Error('签发件里没有这个段落')
  return { sectionId: id, replacement: text(replacement, '拟改正文', 2000) }
}

function applicantName(value: unknown): string {
  return text(value, '回传申请人', 120)
}

export async function makeReturnedEdit(
  copy: Copy,
  sectionId: string,
  replacement: string,
  applicant?: string,
): Promise<ReturnedEdit> {
  const fields = replyFields(copy, sectionId, replacement)
  const edit: ReturnedEdit = { reference: copy.reference, copyDigest: await copyDigest(copy), ...fields }
  if (applicant !== undefined) edit.applicant = applicantName(applicant)
  return edit
}

export async function verifyReturnedEdit(input: string, copy: Copy): Promise<ReturnedEdit> {
  const raw = parseDocument(input, '修订回传')
  const digest = await copyDigest(copy)
  if (raw.reference !== copy.reference || raw.copyDigest !== digest) throw new Error('修订回传与选中的签发件不匹配')
  const edit: ReturnedEdit = {
    reference: copy.reference,
    copyDigest: digest,
    ...replyFields(copy, raw.sectionId, raw.replacement),
  }
  if (raw.applicant !== undefined) edit.applicant = applicantName(raw.applicant)
  return edit
}

export function saveReturnedEdit(docket: Docket, edit: ReturnedEdit) {
  const delivery = findDelivery(docket, edit.reference)
  if (delivery.archivedAt) {
    throw new Error('该签发件已归档，请从“归档后复核”面板由原归档接办回传')
  }
  const same = docket.replies.some(({ edit: known }) =>
    known.reference === edit.reference && known.sectionId === edit.sectionId && known.replacement === edit.replacement,
  )
  if (!same) docket.replies.push({ edit, nextReference: null })
}

export function createRevisedPacket(docket: Docket, edit: ReturnedEdit, version: string): string {
  const candidate = docket.replies.find(item => item.edit.reference === edit.reference &&
    item.edit.sectionId === edit.sectionId && item.edit.replacement === edit.replacement)
  if (!candidate) throw new Error('请先登记修订回传')
  if (candidate.nextReference) return candidate.nextReference
  const original = docket.reviews.find(item => packetKey(item.packet) === edit.reference)
  if (!original || original.state !== '已签发') throw new Error('签发原件无法找到')
  const packet: Packet = {
    ...original.packet,
    revision: editionId(version, '后续材料版本'),
    sections: original.packet.sections.map(section => section.id === edit.sectionId && section.scope === '对方可阅'
      ? { ...section, text: edit.replacement }
      : section),
  }
  register(docket, packet)
  const key = packetKey(packet)
  candidate.nextReference = key
  return key
}

export function registerDispatch(docket: Docket, id: string, references: string[], date: string) {
  id = editionId(id, '交接批号')
  if (!references.length || references.length > 20) throw new Error('请选择 1 至 20 份签发件')
  if (docket.dispatches.some(item => item.id === id)) throw new Error('交接批号已经存在，请打开原批次')
  const copies = [...new Set(references)].map(reference => findDelivery(docket, reference).copy)
  const recipient = copies[0].counterparty
  if (copies.some(copy => copy.counterparty !== recipient)) throw new Error('请将不同交付对象分开交接')
  const encoded = JSON.stringify({ batch: id, recipient, copies }, null, 2)
  readDispatchFile(encoded)
  docket.dispatches.push({ id, recipient, references: copies.map(copy => copy.reference), createdAt: date })
}

export function downloadDispatch(docket: Docket, id: string) {
  const dispatch = docket.dispatches.find(item => item.id === id)
  if (!dispatch) throw new Error('交接批次不存在')
  const copies = dispatch.references.map(reference => findDelivery(docket, reference).copy)
  downloadJson({ batch: dispatch.id, recipient: dispatch.recipient, copies }, `${dispatch.id}-dispatch.json`)
}

type DispatchFile = { batch: string; recipient: string; copies: Copy[] }

export function readDispatchFile(input: string): DispatchFile {
  const raw = parseDocument(input, '合同交接包', 2 * 1024 * 1024)
  const batch = editionId(raw.batch, '交接批号')
  const recipient = text(raw.recipient, '交付对象', 120)
  if (!Array.isArray(raw.copies) || !raw.copies.length || raw.copies.length > 20) throw new Error('交接包需要包含 1 至 20 份签发件')
  const copies = raw.copies.map(value => readCopy(JSON.stringify(value)))
  if (new Set(copies.map(copy => copy.reference)).size !== copies.length || copies.some(copy => copy.counterparty !== recipient)) {
    throw new Error('交接包内的签发件重复或交付对象不一致')
  }
  return { batch, recipient, copies }
}

export function downloadJson(value: unknown, filename: string) {
  const body = JSON.stringify(value, null, 2)
  const url = URL.createObjectURL(new Blob([body], { type: 'application/json' }))
  const anchor = document.createElement('a')
  anchor.download = filename
  anchor.href = url
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function downloadCopy(copy: Copy) {
  downloadJson(copy, `${copy.documentId}-${copy.revision}.json`)
}
