import { describe, it, expect, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import {
  acknowledge,
  archiveCopy,
  issue,
  loadDocket,
  register,
  storageKey,
  updateDocket,
} from '@/domain/material-circulation'
import type { Packet } from '@/domain/material-circulation'
import ArchiveReviewPanel from '@/components/ArchiveReviewPanel.vue'

const packet: Packet = {
  documentId: 'HT-200',
  revision: 'R1',
  counterparty: '南坡合作方',
  sections: [
    { id: 'delivery-place', text: '交货地点：北门', format: '重点', scope: '对方可阅' },
    { id: 'team-note', text: '班组确认附注', format: '强调', scope: '对方可阅' },
    { id: 'internal-deal', text: '内部约定', format: '正文', scope: '仅供经办' },
  ],
}

const t = (n: number) => new Date(Date.UTC(2026, 11, 12, 8, 0, n)).toISOString()

describe('ArchiveReviewPanel 组件', () => {
  beforeEach(() => {
    localStorage.removeItem(storageKey)
    updateDocket(localStorage, docket => {
      register(docket, structuredClone(packet))
      issue(docket, 'HT-200/R1', t(0))
      acknowledge(docket, 'HT-200/R1', t(1))
      archiveCopy(docket, 'HT-200/R1', t(2))
    })
  })

  it('挂载后能列出已归档签发件，并在选中后展示复核区域', async () => {
    const wrapper = mount(ArchiveReviewPanel, { global: { stubs: { RouterLink: true } } })
    expect(wrapper.text()).toContain('归档后转回复核')
    expect(wrapper.text()).toContain('HT-200/R1')

    await wrapper.find('select').setValue('HT-200/R1')
    expect(wrapper.text()).toContain('接办修订回传')
    expect(loadDocket(localStorage).deliveries[0].archivedAt).toBe(t(2))
  })

  it('未填写申请人时选择回传文件会给出提示', async () => {
    const wrapper = mount(ArchiveReviewPanel, { global: { stubs: { RouterLink: true } } })
    await wrapper.find('select').setValue('HT-200/R1')
    const file = new File(['{}'], 'edit.json', { type: 'application/json' })
    const input = wrapper.findAll('input[type="file"]')[0]
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
    await input.trigger('change')
    expect(wrapper.text()).toContain('请先填写回传申请人')
  })
})
