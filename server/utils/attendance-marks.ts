import { toIso } from './datetime'

export interface PersonMarkRow {
  id: number
  personId: number
  dateKey: string
  slotKey: string
  slotLabel: string | null
  reason: string
  note: string | null
  createdById: number | null
  createdByName: string | null
  createdAt: Date
  updatedAt: Date
}

export function serializePersonMark(row: PersonMarkRow) {
  return {
    id: row.id,
    personId: row.personId,
    date: row.dateKey,
    slotKey: row.slotKey,
    slotLabel: row.slotLabel,
    reason: row.reason,
    note: row.note,
    createdById: row.createdById,
    createdByName: row.createdByName,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  }
}
