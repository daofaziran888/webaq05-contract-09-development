import { describe, it, expect, beforeEach } from 'vitest'
import {
  acknowledge,
  archiveCopy,
  copyDigest,
  issue,
  loadDocket,
  makeReturnedEdit,
  register,
  saveReturnedEdit,
  storageKey,
  updateDocket,
} from '@/domain/material-circulation'
import type { Copy, Docket, Packet, ReturnedEdit } from '@/domain/material-circulation'
import {
  archiveReviewSummary,
  buildPreview,
  closeReviewCase,
  createReviewFollowUp,
  deliverReviewCopy,
  foldRequest,
  intakeReviewRequest,
  makeReviewEdit,
  makeReviewReceipt,
  openReviewCase,
  readReviewCopyFile,
  recordReviewReceipt,
  requestReplacementCopy,
  reviewCopyDigest,
  separateRequest,
  setGrant,
  verifyReviewReceipt,
} from '@/domain/archive-review'

// ── 本地内存 Storage，替代 localStorage ──
class MemoryStorage implements Storage {
  private map = new Map<string, string>()
  get length() { return this.map.size }
  clear() { this.map.clear() }
  getItem(key: string) { return this.map.has(key) ? this.map.get(key)! : null }
  key(index: number) { return [...this.map.keys()][index] ?? null }
  removeItem(key: string) { this.map.delete(key) }
  setItem(key: string, value: string) { this.map.set(key, value) }
}

const storage = new MemoryStorage()

// 与场景一致的原档：交货地点 + 班组确认附注（可阅）+ 经办内部约定（不可交阅）
const basePacket: Packet = {
  documentId: 'HT-099',
  revision: 'R1',
  counterparty: '北岭设备合作方',
  sections: [
    { id: 'delivery-place', text: '交货地点：北门', format: '重点', scope: '对方可阅' },
    { id: 'team-note', text: '班组确认附注：到场前两小时电话确认', format: '强调', scope: '对方可阅' },
    { id: 'internal-deal', text: '备用验收人由经办律师另行确认', format: '正文', scope: '仅供经办' },
  ],
}

const t = (n: number) => new Date(Date.UTC(2026, 11, 11, 8, 0, n)).toISOString()

function freshArchivedDocket(): Docket {
  storage.clear()
  const docket = updateDocket(storage, current => {
    register(current, structuredClone(basePacket))
    issue(current, 'HT-099/R1', t(0))
    acknowledge(current, 'HT-099/R1', t(1))
    archiveCopy(current, 'HT-099/R1', t(2))
  })
  return docket
}

function originalCopy(docket: Docket): Copy {
  return docket.deliveries.find(item => item.copy.reference === 'HT-099/R1')!.copy
}

async function editFromOriginal(docket: Docket, applicant: string, replacement: string): Promise<ReturnedEdit> {
  return makeReturnedEdit(originalCopy(docket), 'delivery-place', replacement, applicant)
}

describe('归档后转回复核 —— 东西门场景', () => {
  beforeEach(freshArchivedDocket)

  it('原归档保持不变，且旧的回传办理入口对归档件关闭', async () => {
    const docket = loadDocket(storage)
    const before = JSON.stringify(originalCopy(docket))
    const edit = await editFromOriginal(docket, '甲', '交货地点：东门')
    expect(() => saveReturnedEdit(docket, edit)).toThrow('归档后复核')
    // 未写入旧台账回复
    expect(loadDocket(storage).replies).toHaveLength(0)
    expect(JSON.stringify(originalCopy(loadDocket(storage)))).toBe(before)
  })

  it('先办路线：乙先收含附注西门件 → 撤附注 → 凭首件回执再要一份 → 甲另办东门', async () => {
    let docket = loadDocket(storage)
    const source = originalCopy(docket)

    // 两份真实回传：甲东门、乙西门，都从原归档接办
    const editJia = await editFromOriginal(docket, '甲', '交货地点：东门')
    const editYi = await editFromOriginal(docket, '乙', '交货地点：西门')
    await updateAndAwait(current => intakeReviewRequest(current, editJia, t(3)))
    await updateAndAwait(current => intakeReviewRequest(current, editYi, t(4)))
    docket = loadDocket(storage)
    const [reqJia, reqYi] = docket.reviewRequests!
    expect(reqJia.applicant).toBe('甲')
    expect(reqYi.applicant).toBe('乙')
    expect(docket.reviewRequests).toHaveLength(2)

    // 先办乙：单独开案 = 另办；甲保持待核定
    let caseYi: ReturnType<typeof openReviewCase> | undefined
    docket = updateDocket(storage, current => { caseYi = openReviewCase(current, 'HT-099/R1', [reqYi.id], '西门可供本班查验，先办', t(5)) })
    expect(caseYi!.requestIds).toEqual([reqYi.id])
    expect(loadDocket(storage).reviewRequests!.find(r => r.id === reqYi.id)!.decision).toBe('另办')
    expect(loadDocket(storage).reviewRequests!.find(r => r.id === reqJia.id)!.decision).toBe('待核定')
    expect(caseYi!.grants['乙'].sort()).toEqual(['delivery-place', 'team-note'])

    // 出预览：含西门 + 附注，不含内部约定
    let preview = await updateAndAwait(current => buildPreview(current, caseYi!.id, '乙', t(6)))
    expect(preview.state).toBe('预览')
    expect(preview.sections.map(s => s.id).sort()).toEqual(['delivery-place', 'team-note'])
    expect(preview.sections.find(s => s.id === 'delivery-place')!.text).toBe('交货地点：西门')
    expect(preview.sections.every(s => s.scope === '对方可阅')).toBe(true)
    // 预览不能生成回执
    await expect(makeReviewReceipt(preview, t(7))).rejects.toThrow('预览')
    // 预览不是实收：来件尚未记录收件
    expect(loadDocket(storage).reviewRequests!.find(r => r.id === reqYi.id)!.deliveredAt).toBeNull()

    // 实交首件（含附注的西门件），内容冻结
    let firstDelivered = await updateAndAwait(current => deliverReviewCopy(current, caseYi!.id, '乙', t(8)))
    expect(firstDelivered.state).toBe('已交付')
    const firstDigest = await reviewCopyDigest(firstDelivered)
    expect(firstDelivered.deliveries).toHaveLength(1)
    expect(loadDocket(storage).reviewRequests!.find(r => r.id === reqYi.id)!.deliveredAt).toBe(t(8))
    // 原归档仍不改
    expect(await copyDigest(originalCopy(loadDocket(storage)))).toBe(await copyDigest(source))

    // 审核岗在东门核明前撤下乙的附注交阅范围，西门地点不变
    docket = updateDocket(storage, current => { setGrant(current, caseYi!.id, '乙', 'team-note', false) })
    const grantedAfter = loadDocket(storage).reviewCases!.find(c => c.id === caseYi!.id)!.grants['乙']
    expect(grantedAfter).toEqual(['delivery-place'])
    // 已实交首件是冻结快照，仍带附注
    const frozenFirst = loadDocket(storage).reviewCopies!.find(c => c.reference === firstDelivered.reference)!
    expect(frozenFirst.sections.map(s => s.id)).toContain('team-note')
    // 来件申请的地点段落不能撤下
    expect(() => updateDocket(storage, current => setGrant(current, caseYi!.id, '乙', 'delivery-place', false)))
      .toThrow('必须保留交阅')

    // 乙就实际收到的首份西门件交回执：按真实首件摘要核验
    const receipt = await makeReviewReceipt(firstDelivered, t(9))
    expect(receipt.reviewState).toBe('已交付')
    const checked = await updateAndAwaitResult(current => verifyReviewReceipt(current, JSON.stringify(receipt)))
    docket = updateDocket(storage, current => { recordReviewReceipt(current, checked.receipt) })
    expect(loadDocket(storage).reviewCopies!.find(c => c.reference === firstDelivered.reference)!.deliveries[0].receipt)
      .toMatchObject({ acknowledgedAt: t(9) })

    // 乙再请求一份西门件：按当前获准范围（无附注）出新预览，历史首件不变
    let secondPreview = await updateAndAwait(current => requestReplacementCopy(current, caseYi!.id, '乙', t(10)))
    expect(secondPreview.state).toBe('预览')
    expect(secondPreview.reference).not.toBe(firstDelivered.reference)
    expect(secondPreview.sections.map(s => s.id)).toEqual(['delivery-place'])
    expect(secondPreview.sections[0].text).toBe('交货地点：西门')
    // 重新交付只出获准地点
    let secondDelivered = await updateAndAwait(current => deliverReviewCopy(current, caseYi!.id, '乙', t(11)))
    expect(secondDelivered.sections.map(s => s.id)).toEqual(['delivery-place'])
    expect(secondDelivered.deliveries).toHaveLength(1)

    // 甲另办：东门核明后单独开案，只给甲东门
    let caseJia: ReturnType<typeof openReviewCase> | undefined
    docket = updateDocket(storage, current => { caseJia = openReviewCase(current, 'HT-099/R1', [reqJia.id], '东门约定已核对', t(12)) })
    expect(caseJia!.id).not.toBe(caseYi!.id)
    const jiaCopy = await updateAndAwait(current => deliverReviewCopy(current, caseJia!.id, '甲', t(13)))
    expect(jiaCopy.sections.find(s => s.id === 'delivery-place')!.text).toBe('交货地点：东门')
    expect(jiaCopy.applicant).toBe('甲')

    // 隔离：乙不能访问甲件（乙的复核副本不含甲的来件/东门内容）
    const yiCopies = loadDocket(storage).reviewCopies!.filter(c => c.applicant === '乙')
    expect(yiCopies.every(c => c.requestIds.includes(reqJia.id))).toBe(false)
    expect(yiCopies.every(c => c.sections.every(s => s.text !== '交货地点：东门'))).toBe(true)
    // 乙的来件办后续时，不会带入甲的东门修订
    updateDocket(storage, current => { createReviewFollowUp(current, reqYi.id, 'R-yi-follow') })
    const yiFollow = loadDocket(storage).reviews.find(r =>
      `${r.packet.documentId}/${r.packet.revision}` === 'HT-099/R-yi-follow')!
    expect(yiFollow.packet.sections.find(s => s.id === 'delivery-place')!.text).toBe('交货地点：西门')
    expect(yiFollow.packet.sections.every(s => s.text !== '交货地点：东门')).toBe(true)
    // 乙不能接办东门意见：东门来件只属于甲；甲用自己的实交件办出后续审阅
    let followJia = ''
    updateDocket(storage, current => { followJia = createReviewFollowUp(current, reqJia.id, 'R-east') })
    expect(followJia).toBe('HT-099/R-east')
    const followReview = loadDocket(storage).reviews.find(r => `${r.packet.documentId}/${r.packet.revision}` === followJia)!
    expect(followReview.state).toBe('待审阅')
    expect(followReview.packet.sections.find(s => s.id === 'delivery-place')!.text).toBe('交货地点：东门')

    // 接班汇总：按原归档号查清两份来件、决定与实际新审阅
    const summary = archiveReviewSummary(loadDocket(storage), 'HT-099/R1')
    expect(summary.requests).toHaveLength(2)
    expect(summary.cases.map(c => c.id).sort()).toEqual([caseJia!.id, caseYi!.id].sort())
    const deliveredRefs = summary.copies.filter(c => c.state === '已交付').map(c => c.reference)
    expect(deliveredRefs).toContain(firstDelivered.reference)
    expect(deliveredRefs).toContain(secondDelivered.reference)
    expect(deliveredRefs).toContain(jiaCopy.reference)
  })

  it('合办路线：一次复核给两人分别出各自获准实件，未实交前预览不作数', async () => {
    let docket = loadDocket(storage)
    const editJia = await editFromOriginal(docket, '甲', '交货地点：东门')
    const editYi = await editFromOriginal(docket, '乙', '交货地点：西门')
    await intake(editJia, t(3))
    await intake(editYi, t(4))
    docket = loadDocket(storage)
    const [reqJia, reqYi] = docket.reviewRequests!

    // 两份来件合入一次复核
    let merged: ReturnType<typeof openReviewCase> | undefined
    docket = updateDocket(storage, current => {
      merged = openReviewCase(current, 'HT-099/R1', [reqJia.id, reqYi.id], '东门核明后合办', t(5))
    })
    expect(merged!.requestIds).toHaveLength(2)
    expect(loadDocket(storage).reviewRequests!.every(r => r.decision === '合入')).toBe(true)

    // 合办路线尚未实交任何一件
    const previewJia = await updateAndAwait(current => buildPreview(current, merged!.id, '甲', t(6)))
    expect(previewJia.state).toBe('预览')
    // 未实交时的旧预览不能作为实收
    const fakeReceiptInput = JSON.stringify({
      reference: previewJia.reference,
      reviewState: '预览',
      copyDigest: await reviewCopyDigest(previewJia),
      acknowledgedAt: t(7),
    })
    await expect(updateAndAwaitResult(current => verifyReviewReceipt(current, fakeReceiptInput))).rejects.toThrow('预览')
    // 预览文件也不能回传修订
    const previewFile = JSON.stringify(previewJia)
    const reopenedPreview = readReviewCopyFile(previewFile)
    expect(reopenedPreview.state).toBe('预览')
    await expect(makeReviewEdit(reopenedPreview, 'delivery-place', '改期', '甲')).rejects.toThrow('预览')

    // 两人分别出各自获准实件
    const jiaReal = await updateAndAwait(current => deliverReviewCopy(current, merged!.id, '甲', t(8)))
    const yiReal = await updateAndAwait(current => deliverReviewCopy(current, merged!.id, '乙', t(9)))
    expect(jiaReal.sections.find(s => s.id === 'delivery-place')!.text).toBe('交货地点：东门')
    expect(yiReal.sections.find(s => s.id === 'delivery-place')!.text).toBe('交货地点：西门')
    // 班内两人都收到相应地点
    expect(loadDocket(storage).reviewRequests!.map(r => r.deliveredAt)).toEqual([t(8), t(9)])

    // 复核副本文件只含获准交阅正文和格式，能被查验页读回
    const file = readReviewCopyFile(JSON.stringify(jiaReal))
    expect(file.sections.every(s => s.scope === '对方可阅')).toBe(true)
    expect(file.applicant).toBe('甲')
    expect(file.sourceReference).toBe('HT-099/R1')
  })

  it('两个窗口同时提交乙的同一回传，回到同一次复核且原档与回执可互核', async () => {
    let docket = loadDocket(storage)
    const editYi = await editFromOriginal(docket, '乙', '交货地点：西门')

    // 模拟两个窗口各自载入同一份回传文件并分别提交
    await intake(structuredClone(editYi), t(3))
    await intake(structuredClone(editYi), t(3))
    expect(loadDocket(storage).reviewRequests).toHaveLength(1)
    const reqYi = loadDocket(storage).reviewRequests![0]

    let caseYi: ReturnType<typeof openReviewCase> | undefined
    docket = updateDocket(storage, current => { caseYi = openReviewCase(current, 'HT-099/R1', [reqYi.id], '先办西门', t(4)) })
    const delivered = await updateAndAwait(current => deliverReviewCopy(current, caseYi!.id, '乙', t(5)))
    const receipt = await makeReviewReceipt(delivered, t(6))
    const checked = await updateAndAwaitResult(current => verifyReviewReceipt(current, JSON.stringify(receipt)))
    updateDocket(storage, current => recordReviewReceipt(current, checked.receipt))

    // 原归档件、原回执、复核件摘要仍能相互核对
    const sourceDelivery = loadDocket(storage).deliveries.find(d => d.copy.reference === 'HT-099/R1')!
    expect(reqYi.sourceDigest).toBe(await copyDigest(sourceDelivery.copy))
    expect(delivered.sourceDigest).toBe(await copyDigest(sourceDelivery.copy))
    const storedReceipt = loadDocket(storage).reviewCopies!.find(c => c.reference === delivered.reference)!.deliveries[0].receipt!
    expect(storedReceipt.copyDigest).toBe(await reviewCopyDigest(delivered))
  })

  it('合入后可改为另办，且后续审阅只能基于本人实交件', async () => {
    let docket = loadDocket(storage)
    const editJia = await editFromOriginal(docket, '甲', '交货地点：东门')
    const editYi = await editFromOriginal(docket, '乙', '交货地点：西门')
    await intake(editJia, t(3))
    await intake(editYi, t(4))
    docket = loadDocket(storage)
    const [reqJia, reqYi] = docket.reviewRequests!

    let merged: ReturnType<typeof openReviewCase> | undefined
    docket = updateDocket(storage, current => { merged = openReviewCase(current, 'HT-099/R1', [reqJia.id, reqYi.id], '先合办', t(5)) })
    // 甲改另办
    let solo: ReturnType<typeof separateRequest> | undefined
    docket = updateDocket(storage, current => { solo = separateRequest(current, reqJia.id, '东门需另核', t(6)) })
    expect(loadDocket(storage).reviewCases!.find(c => c.id === merged!.id)!.requestIds).toEqual([reqYi.id])
    expect(loadDocket(storage).reviewRequests!.find(r => r.id === reqJia.id)!.caseId).toBe(solo!.id)
    expect(loadDocket(storage).reviewRequests!.find(r => r.id === reqJia.id)!.decision).toBe('另办')

    // 未实交不能办后续
    expect(() => createReviewFollowUp(loadDocket(storage), reqYi.id, 'R-x')).toThrow('尚未实际收到')

    // 也可以把待核定来件再合入已有复核
    const editBing = await editFromOriginal(loadDocket(storage), '丙', '交货地点：南门')
    await intake(editBing, t(7))
    const reqBing = loadDocket(storage).reviewRequests!.find(r => r.applicant === '丙')!
    updateDocket(storage, current => foldRequest(current, reqBing.id, merged!.id))
    expect(loadDocket(storage).reviewRequests!.find(r => r.id === reqBing.id)!.decision).toBe('合入')

    // 办结后不能再合入
    updateDocket(storage, current => closeReviewCase(current, merged!.id, t(8)))
    const editDing = await editFromOriginal(loadDocket(storage), '丁', '交货地点：中门')
    await intake(editDing, t(9))
    const reqDing = loadDocket(storage).reviewRequests!.find(r => r.applicant === '丁')!
    expect(() => updateDocket(storage, current => foldRequest(current, reqDing.id, merged!.id))).toThrow('已办结')
  })

  it('用本人实交复核件再回传修订，能从该实件接办且不串申请人', async () => {
    let docket = loadDocket(storage)
    const editYi = await editFromOriginal(docket, '乙', '交货地点：西门')
    await intake(editYi, t(3))
    docket = loadDocket(storage)
    const reqYi = docket.reviewRequests![0]
    let caseYi: ReturnType<typeof openReviewCase> | undefined
    docket = updateDocket(storage, current => { caseYi = openReviewCase(current, 'HT-099/R1', [reqYi.id], '西门', t(4)) })
    const delivered = await updateAndAwait(current => deliverReviewCopy(current, caseYi!.id, '乙', t(5)))

    // 乙基于自己的实交西门件再回传
    const file = readReviewCopyFile(JSON.stringify(delivered))
    const secondEdit = await makeReviewEdit(file, 'delivery-place', '交货地点：西门（二号门）', '乙')
    await intake(secondEdit, t(6))
    const follow = loadDocket(storage).reviewRequests!.find(r => r.replacement.includes('二号门'))!
    expect(follow.sourceReference).toBe('HT-099/R1')
    expect(follow.applicant).toBe('乙')

    // 摘要不符的回传不能接办
    const tampered: ReturnedEdit = { ...secondEdit, copyDigest: 'deadbeef' }
    await expect(intake(tampered, t(7))).rejects.toThrow('不匹配')
  })
})

// 异步领域动作：先加载台账、执行（含摘要计算）、再整体落盘
async function mutate<T>(fn: (docket: Docket) => Promise<T> | T): Promise<T> {
  const docket = loadDocket(storage)
  const result = await fn(docket)
  storage.setItem(storageKey, JSON.stringify(docket))
  return result
}

function intake(edit: ReturnedEdit, date: string) {
  return mutate(current => intakeReviewRequest(current, edit, date))
}

function updateAndAwait<T>(fn: (docket: Docket) => Promise<T> | T): Promise<T> {
  return mutate(fn)
}

function updateAndAwaitResult<T>(fn: (docket: Docket) => Promise<T>): Promise<T> {
  return mutate(fn)
}
