import { getCollections } from '@/lib/db';
import { ApiError, json, readJson, requireAdmin, requireMutation, route } from '@/lib/http';
import { MAX_RANGE_DAYS, checkEntryWritable, daysInRange, entryTotals, todayInTimeZone, watermarkCutoff, type LedgerEntry } from '@/lib/ledger';
import { clearSettledDueDate, findDebtorById, loadLedger, rememberCategoryPrices, toObjectId } from '@/lib/service';
import { parseEntryAmount, parseEntryDate, parseEntryKind, parseLedgerQuery, parseQuantity, parseString } from '@/lib/validate';
import type { EntryDoc, EntryKind, EntryType } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** Một lần thêm tối đa bao nhiêu khoản (đủ cho một buổi nhập tay). */
const MAX_ITEMS = 50;

type ParsedItem = {
  entryKind: EntryKind;
  category: string;
  quantity: number;
  unitAmount: number;
  amount: number;
  note: string;
};

/** GET /api/debtors/:id/entries — sổ entries (status/month/from/to/page). */
export const GET = route<Context>(async (request, context) => {
  await requireAdmin(request);
  const { id } = await context.params;
  const url = new URL(request.url);
  const q = parseLedgerQuery(url.searchParams);
  return json(await loadLedger(id, q));
});

/**
 * POST /api/debtors/:id/entries — thêm khoản phát sinh.
 *
 * Ngày dùng chung cho cả lần thêm:
 * - một ngày: `{ date }`
 * - khoảng ngày: `{ fromDate, toDate }` → MỘT bản ghi, `startDate = fromDate`,
 *   `date = toDate` (ngày kết thúc là mốc nhóm ngày và tính tổng).
 *
 * Khoản có thể gửi một hoặc nhiều:
 * - nhiều: `{ items: [{ category, unitAmount, quantity, note }, ...] }`
 * - một (client cũ): `{ category, unitAmount, quantity, note }`
 *
 * Tiền: client gửi `unitAmount` (đơn giá ×1) + `quantity`; server tự tính
 * `amount = unitAmount × quantity`. Client rất cũ chỉ gửi `amount` thì coi như
 * đơn giá = amount, số lượng = 1.
 */
export const POST = route<Context>(async (request, context) => {
  await requireAdmin(request);
  requireMutation(request);

  const { id } = await context.params;
  const debtor = await findDebtorById(id);

  const body = await readJson(request);
  const today = todayInTimeZone();

  // ----- ngày: một ngày hay một khoảng (vẫn một bản ghi mỗi khoản) -----
  const hasFrom = body.fromDate !== undefined && body.fromDate !== null && body.fromDate !== '';
  const hasTo = body.toDate !== undefined && body.toDate !== null && body.toDate !== '';
  const isRange = hasFrom || hasTo;

  const fromRaw = isRange ? (hasFrom ? body.fromDate : body.toDate) : body.date;
  const toRaw = isRange ? (hasTo ? body.toDate : body.fromDate) : body.date;

  const parsedFrom = parseEntryDate(fromRaw, today);
  const date = parseEntryDate(toRaw, today); // ngày kết thúc (hoặc ngày duy nhất)

  if (isRange && parsedFrom > date) {
    throw new ApiError(400, 'INVALID_RANGE', 'Ngày bắt đầu phải trước hoặc bằng ngày kết thúc');
  }
  if (isRange && daysInRange(parsedFrom, date) > MAX_RANGE_DAYS) {
    throw new ApiError(400, 'RANGE_TOO_LONG', `Một khoảng chỉ được dài tối đa ${MAX_RANGE_DAYS} ngày`);
  }

  const startDate = isRange ? parsedFrom : null;
  const entryType: EntryType = isRange ? 'range' : 'single';

  // ----- danh sách khoản: một hoặc nhiều -----
  const rawItems = Array.isArray(body.items) && body.items.length > 0 ? body.items : [body];
  if (rawItems.length > MAX_ITEMS) {
    throw new ApiError(400, 'TOO_MANY_ITEMS', `Mỗi lần chỉ thêm được tối đa ${MAX_ITEMS} khoản`);
  }

  const items: ParsedItem[] = rawItems.map((raw, index) => {
    const label = rawItems.length > 1 ? `Khoản ${index + 1}: ` : '';
    const item = (raw ?? {}) as Record<string, unknown>;
    const category = parseString(item.category, { field: `${label}Danh mục`, max: 60, required: true });
    const quantity = parseQuantity(item.quantity);
    const entryKind = parseEntryKind(item.entryKind);
    const unitAmount = parseEntryAmount('unitAmount' in item ? item.unitAmount : item.amount);
    const amount = parseEntryAmount(unitAmount * quantity);
    const note = parseString(item.note, { field: `${label}Ghi chú`, max: 500 });
    return { category, entryKind, quantity, unitAmount, amount, note };
  });

  const { entries, settlements } = await getCollections();
  const settlementDocs = await settlements
    .find({ debtorId: debtor._id })
    .project<{ periodEnd: string; status: 'active' | 'void'; createdAt: Date }>({
      periodEnd: 1,
      status: 1,
      createdAt: 1,
    })
    .toArray();
  const watermark = watermarkCutoff(settlementDocs);

  // Khoản tạo bây giờ nên ngày chốt vẫn thêm được — chỉ chặn ngày trước mốc
  // chốt (khoản tạo sau lúc chốt trong cùng ngày là nợ mới, xem `isSettledEntry`).
  const now = new Date();

  // Cả hai đầu của khoảng đều phải nằm ngoài kỳ đã chốt.
  for (const guardDate of isRange ? [parsedFrom, date] : [date]) {
    const guard = checkEntryWritable(guardDate, watermark, now);
    if (!guard.ok) throw new ApiError(409, guard.code, guard.message);
  }
  const docs: Omit<EntryDoc, '_id'>[] = items.map((item) => ({
    debtorId: toObjectId(id),
    date,
    startDate,
    category: item.category,
    entryKind: item.entryKind,
    amount: item.amount,
    unitAmount: item.unitAmount,
    quantity: item.quantity,
    entryType,
    note: item.note,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  }));

  // Sổ cũ đã hết nợ có thể còn giữ hẹn: dọn trước khi thêm để hẹn đó không
  // áp sang khoản mới, kể cả khi chưa mở sổ/danh sách từ lúc nâng phiên bản.
  if (debtor.dueDate && watermark) {
    const existing = await entries
      .find({ debtorId: debtor._id, deletedAt: null, date: { $lte: today } })
      .project<LedgerEntry>({ date: 1, amount: 1, entryKind: 1, createdAt: 1 })
      .toArray();
    await clearSettledDueDate(debtor, existing, settlementDocs, today);
  }

  const result = await entries.insertMany(docs as EntryDoc[]);
  // Nhớ đơn giá theo danh mục dùng chung để lần sau chọn là tự điền.
  await rememberCategoryPrices(
    items.filter((item) => item.entryKind === 'debt').map((item) => ({ category: item.category, unitAmount: item.unitAmount })),
  );
  const created = docs.map((doc, index) => ({
    id: result.insertedIds[index]!.toString(),
    date: doc.date,
    startDate: doc.startDate ?? null,
    endDate: startDate ? doc.date : null,
    category: doc.category,
    entryKind: doc.entryKind!,
    amount: doc.amount,
    unitAmount: doc.unitAmount ?? doc.amount,
    quantity: doc.quantity ?? 1,
    entryType,
    note: doc.note,
    carryOfSettlementId: null,
    editable: true,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  }));
  const createdTotals = entryTotals(created);

  return json(
    {
      // `entry` giữ nguyên cho client cũ; `entries` cho trường hợp thêm nhiều khoản.
      entry: created[0],
      entries: created,
      createdCount: created.length,
      createdTotal: createdTotals.total,
      createdDebt: createdTotals.debtTotal,
      createdDeduction: createdTotals.deductionTotal,
    },
    { status: 201 },
  );
});
