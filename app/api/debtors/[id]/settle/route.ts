import { getCollections, withTransaction } from '@/lib/db';
import { ApiError, json, readJson, requireAdmin, requireMutation, route } from '@/lib/http';
import { checkSettlement, todayInTimeZone, unsettled, watermarkOf, type LedgerEntry } from '@/lib/ledger';
import { findDebtorById } from '@/lib/service';
import { parseAmount, parseString } from '@/lib/validate';
import type { EntryDoc, SettlementDoc } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** Danh mục của khoản "còn nợ" sinh ra khi chốt MỘT PHẦN. */
const CARRY_CATEGORY = 'Còn nợ sau chốt';

/** 4000000 → "4.000.000₫" (chỉ dùng cho ghi chú của khoản còn nợ). */
function vnd(amount: number): string {
  return `${amount.toLocaleString('vi-VN')}₫`;
}

/**
 * GET /api/debtors/:id/settle?periodEnd=YYYY-MM-DD — xem trước kỳ sẽ chốt.
 * Không ghi gì cả, dùng cho dialog "Chốt đã thanh toán".
 */
export const GET = route<Context>(async (request, context) => {
  await requireAdmin(request);

  const { id } = await context.params;
  const debtor = await findDebtorById(id);
  const url = new URL(request.url);
  const today = todayInTimeZone();
  const periodEnd = parseString(url.searchParams.get('periodEnd'), { field: 'Ngày chốt', max: 10, required: true });

  const { entries, settlements } = await getCollections();
  const [existing, rows] = await Promise.all([
    settlements
      .find({ debtorId: debtor._id })
      .project<{ periodEnd: string; status: 'active' | 'void'; createdAt: Date }>({
        periodEnd: 1,
        status: 1,
        createdAt: 1,
      })
      .toArray(),
    entries
      .find({ debtorId: debtor._id, deletedAt: null, date: { $lte: periodEnd } })
      .project<LedgerEntry>({ date: 1, amount: 1, entryKind: 1, createdAt: 1 })
      .toArray(),
  ]);

  const check = checkSettlement(rows, existing, periodEnd, today);
  if (!check.ok) {
    return json({
      ok: false,
      periodStart: watermarkOf(existing),
      periodEnd,
      amount: 0,
      debtTotal: 0,
      deductionTotal: 0,
      entryCount: 0,
      dayCount: 0,
      code: check.code,
      message: check.message,
    });
  }

  return json({ ...check, today });
});

/**
 * POST /api/debtors/:id/settle — chốt đã thanh toán (BRIEF §5.2).
 *
 * Chạy trong transaction: đọc lại W, tính tổng, insert settlement.
 * Nếu W đã đổi so với lúc mở dialog (`expectedWatermark`) → từ chối, yêu cầu tải lại.
 * KHÔNG xoá khoản nào — settlement chỉ là mốc thời gian. Riêng chốt MỘT PHẦN
 * (`amount` < tổng kỳ) thì phần còn nợ được ghi thêm thành một khoản mới.
 */
export const POST = route<Context>(async (request, context) => {
  await requireAdmin(request);
  requireMutation(request);

  const { id } = await context.params;
  const debtor = await findDebtorById(id);

  const body = await readJson(request);
  const today = todayInTimeZone();
  const periodEndRaw = parseString(body.periodEnd, { field: 'Ngày chốt', max: 10, required: true });

  // `amount` = số tiền THỰC NHẬN, do chủ nợ tự điền. Không gửi → chốt đủ kỳ.
  const paidInput =
    body.amount === undefined || body.amount === null || body.amount === '' ? null : parseAmount(body.amount);

  const expectedRaw = body.expectedWatermark;
  const expectedWatermark =
    expectedRaw === null || expectedRaw === undefined ? undefined : parseString(expectedRaw, { field: 'Mốc chốt', max: 10 });

  if (periodEndRaw > today) throw new ApiError(400, 'FUTURE_DATE', 'Ngày chốt không được ở tương lai');

  const settlement = await withTransaction(async (session) => {
    const { debtors, entries, settlements } = await getCollections();
    const options = session ? { session } : {};

    const existing = await settlements
      .find({ debtorId: debtor._id }, options)
      .project<{ periodEnd: string; status: 'active' | 'void'; createdAt: Date }>({
        periodEnd: 1,
        status: 1,
        createdAt: 1,
      })
      .toArray();
    const watermark = watermarkOf(existing);

    // Optimistic concurrency: W phải giống lúc mở dialog.
    if (expectedWatermark !== undefined && expectedWatermark !== (watermark ?? '')) {
      throw new ApiError(409, 'STALE_WATERMARK', 'Sổ đã thay đổi. Vui lòng tải lại trang rồi chốt lại.');
    }

    const rows = await entries
      // Đọc cả sổ để biết sau chốt còn nợ không, kể cả các khoản sau ngày chốt.
      .find({ debtorId: debtor._id, deletedAt: null, date: { $lte: today } }, options)
      .project<LedgerEntry>({ date: 1, amount: 1, entryKind: 1, createdAt: 1 })
      .toArray();

    const check = checkSettlement(rows, existing, periodEndRaw, today);
    if (!check.ok) throw new ApiError(409, check.code, check.message);

    const total = check.amount;
    const received = paidInput === null ? total : paidInput;
    if (received < 0) throw new ApiError(400, 'INVALID_AMOUNT', 'Số tiền đã nhận không được âm');
    if (received === 0 && total > 0) {
      throw new ApiError(400, 'INVALID_AMOUNT', 'Số tiền đã nhận phải lớn hơn 0');
    }
    if (received > total) {
      throw new ApiError(409, 'AMOUNT_OVER_TOTAL', `Số tiền đã nhận không được lớn hơn tổng kỳ (${vnd(total)})`);
    }
    if (received !== total && total <= 0) {
      throw new ApiError(400, 'INVALID_AMOUNT', 'Kỳ này không có số dư để nhận một phần');
    }

    const carriedAmount = total - received;
    const settledAt = new Date();
    const doc: Omit<SettlementDoc, '_id'> = {
      debtorId: debtor._id,
      periodStart: check.periodStart,
      periodEnd: check.periodEnd,
      amount: received,
      periodAmount: total,
      carriedAmount,
      carryEntryId: null,
      entryCount: check.entryCount,
      status: 'active',
      voidReason: null,
      createdAt: settledAt,
      voidedAt: null,
    };
    const result = await settlements.insertOne(doc as SettlementDoc, options);

    let carryEntryId = null as SettlementDoc['carryEntryId'];
    if (carriedAmount > 0) {
      // Phần chưa nhận vẫn là nợ: ghi thành một khoản mới trong đúng ngày chốt.
      // `createdAt` phải SAU giờ chốt — nếu không `isSettledEntry` coi nó thuộc kỳ
      // đã chốt và phần nợ này biến mất khỏi sổ.
      const carryAt = new Date(settledAt.getTime() + 1);
      const carryDoc: Omit<EntryDoc, '_id'> = {
        debtorId: debtor._id,
        date: check.periodEnd,
        category: CARRY_CATEGORY,
        amount: carriedAmount,
        unitAmount: carriedAmount,
        quantity: 1,
        entryType: 'single',
        entryKind: 'debt',
        startDate: null,
        carryOfSettlementId: result.insertedId,
        note: `Còn lại sau chốt ngày ${check.periodEnd} — đã nhận ${vnd(received)}/${vnd(total)}`,
        createdAt: carryAt,
        updatedAt: carryAt,
        deletedAt: null,
      };
      const carry = await entries.insertOne(carryDoc as EntryDoc, options);
      carryEntryId = carry.insertedId;
      await settlements.updateOne({ _id: result.insertedId }, { $set: { carryEntryId } }, options);
    }

    // Hẹn trả chỉ áp cho phần đang nợ. Chốt hết thì bỏ hẹn ngay trong cùng
    // transaction; chốt một phần hoặc còn khoản sau ngày chốt thì giữ hẹn.
    const remaining = unsettled(rows, { date: check.periodEnd, at: settledAt }, today) + carriedAmount;
    if (remaining <= 0) {
      await debtors.updateOne(
        { _id: debtor._id },
        { $set: { dueDate: null, dueDateUpdatedAt: settledAt } },
        options,
      );
    }

    return {
      settlement: { ...doc, carryEntryId, _id: result.insertedId } as SettlementDoc,
      dayCount: check.dayCount,
    };
  });

  return json(
    {
      settlement: {
        id: settlement.settlement._id.toString(),
        periodStart: settlement.settlement.periodStart,
        periodEnd: settlement.settlement.periodEnd,
        amount: settlement.settlement.amount,
        periodAmount: settlement.settlement.periodAmount ?? settlement.settlement.amount,
        carriedAmount: settlement.settlement.carriedAmount ?? 0,
        entryCount: settlement.settlement.entryCount,
        dayCount: settlement.dayCount,
        status: settlement.settlement.status,
        voidReason: null,
        createdAt: settlement.settlement.createdAt.toISOString(),
        voidedAt: null,
      },
    },
    { status: 201 },
  );
});
