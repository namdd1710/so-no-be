import { getCollections } from '@/lib/db';
import { ApiError, json, readJson, requireAdmin, requireMutation, route } from '@/lib/http';
import { checkEntryWritable, entryKindOf, isSettledEntry, todayInTimeZone, watermarkCutoff } from '@/lib/ledger';
import { rememberCategoryPrices, toObjectId } from '@/lib/service';
import { parseEntryAmount, parseEntryDate, parseEntryKind, parseEntryMoney, parseQuantity, parseString } from '@/lib/validate';
import type { EntryDoc } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

async function loadEntry(id: string) {
  const { entries, settlements } = await getCollections();
  const entry = await entries.findOne({ _id: toObjectId(id), deletedAt: null });
  if (!entry) throw new ApiError(404, 'NOT_FOUND', 'Không tìm thấy khoản này');
  const settlementDocs = await settlements
    .find({ debtorId: entry.debtorId })
    .project<{ periodEnd: string; status: 'active' | 'void'; createdAt: Date }>({
      periodEnd: 1,
      status: 1,
      createdAt: 1,
    })
    .toArray();
  return { entry, cutoff: watermarkCutoff(settlementDocs) };
}

/** PATCH /api/entries/:id — sửa khoản (chặn nếu thuộc kỳ đã chốt). */
export const PATCH = route<Context>(async (request, context) => {
  await requireAdmin(request);
  requireMutation(request);

  const { id } = await context.params;
  const { entry, cutoff } = await loadEntry(id);

  if (entry.carryOfSettlementId) {
    throw new ApiError(
      409,
      'CARRY_ENTRY',
      'Khoản còn nợ này do lần chốt một phần sinh ra. Huỷ lần chốt đó nếu muốn thay đổi.',
    );
  }

  if (isSettledEntry(entry, cutoff)) {
    throw new ApiError(
      409,
      'LOCKED_PERIOD',
      `Khoản ngày ${entry.date} thuộc kỳ đã chốt (đến ${cutoff!.date}). Huỷ chốt kỳ ${cutoff!.date} để sửa.`,
    );
  }

  const body = await readJson(request);
  const today = todayInTimeZone();
  // Mỗi lần sửa chuẩn hoá khoản cũ về số dương, nhưng giữ nguyên chiều giao dịch.
  const update: Partial<EntryDoc> = {
    updatedAt: new Date(),
    entryKind: parseEntryKind(body.entryKind, entryKindOf(entry)),
    amount: Math.abs(entry.amount),
    unitAmount: Math.abs(entry.unitAmount ?? entry.amount),
  };

  if ('date' in body) {
    const date = parseEntryDate(body.date, today);
    const guard = checkEntryWritable(date, cutoff, entry.createdAt);
    if (!guard.ok) throw new ApiError(409, guard.code, guard.message);
    // Nếu request cũng gửi `startDate` thì cặp ngày được kiểm ở nhánh dưới.
    if (!('startDate' in body) && entry.startDate && entry.startDate > date) {
      throw new ApiError(400, 'INVALID_RANGE', 'Ngày kết thúc phải sau hoặc bằng ngày bắt đầu của khoảng');
    }
    update.date = date;
  }

  // Sửa/đặt lại ngày bắt đầu của khoảng; `null` = biến thành khoản một ngày.
  if ('startDate' in body) {
    if (body.startDate === null || body.startDate === '') {
      update.startDate = null;
      update.entryType = 'single';
    } else {
      const startDate = parseEntryDate(body.startDate, today);
      const guard = checkEntryWritable(startDate, cutoff, entry.createdAt);
      if (!guard.ok) throw new ApiError(409, guard.code, guard.message);
      const endDate = update.date ?? entry.date;
      if (startDate > endDate) {
        throw new ApiError(400, 'INVALID_RANGE', 'Ngày bắt đầu phải trước hoặc bằng ngày kết thúc');
      }
      update.startDate = startDate;
      update.entryType = 'range';
    }
  }
  if ('category' in body) update.category = parseString(body.category, { field: 'Danh mục', max: 60, required: true });
  // Tiền: client mới gửi `unitAmount` (đơn giá) + `quantity`; client cũ chỉ gửi
  // `amount` thì coi đó là đơn giá với số lượng 1. Tổng luôn được tính lại.
  if ('amount' in body || 'unitAmount' in body || 'quantity' in body) {
    const onlyAmount = 'amount' in body && !('unitAmount' in body) && !('quantity' in body);
    const moneyInput = onlyAmount
      ? body.amount
      : 'unitAmount' in body
        ? body.unitAmount
        : Math.abs(entry.unitAmount ?? entry.amount);
    const { unitAmount, entryKind } = parseEntryMoney(moneyInput, body.entryKind, entryKindOf(entry));
    const quantity = onlyAmount ? 1 : 'quantity' in body ? parseQuantity(body.quantity) : (entry.quantity ?? 1);
    const amount = parseEntryAmount(unitAmount * quantity);
    update.unitAmount = unitAmount;
    update.entryKind = entryKind;
    update.quantity = quantity;
    update.amount = amount;
  }
  if ('note' in body) update.note = parseString(body.note, { field: 'Ghi chú', max: 500 });

  const { entries } = await getCollections();
  const result = await entries.findOneAndUpdate({ _id: entry._id, deletedAt: null }, { $set: update }, { returnDocument: 'after' });
  if (!result) throw new ApiError(404, 'NOT_FOUND', 'Không tìm thấy khoản này');

  // Sửa giá/danh mục cũng cập nhật giá mặc định cho lần nhập sau.
  await rememberCategoryPrices(result.entryKind === 'deduction' ? [] : [
    { category: result.category, unitAmount: result.unitAmount ?? result.amount },
  ]);

  return json({
    entry: {
      id: result._id.toString(),
      date: result.date,
      category: result.category,
      amount: Math.abs(result.amount),
      entryKind: entryKindOf(result),
      unitAmount: Math.abs(result.unitAmount ?? result.amount),
      quantity: result.quantity ?? 1,
      // Sửa khoản không đổi nguồn tạo — khoản theo khoảng ngày vẫn là `range`.
      entryType: result.entryType ?? 'single',
      startDate: result.startDate ?? null,
      endDate: result.startDate ? result.date : null,
      note: result.note ?? '',
      carryOfSettlementId: null,
      editable: true,
      createdAt: result.createdAt.toISOString(),
      updatedAt: result.updatedAt.toISOString(),
    },
  });
});

/** DELETE /api/entries/:id — soft delete (chặn nếu thuộc kỳ đã chốt). */
export const DELETE = route<Context>(async (request, context) => {
  await requireAdmin(request);
  requireMutation(request);

  const { id } = await context.params;
  const { entry, cutoff } = await loadEntry(id);

  if (entry.carryOfSettlementId) {
    throw new ApiError(
      409,
      'CARRY_ENTRY',
      'Khoản còn nợ này do lần chốt một phần sinh ra. Huỷ lần chốt đó nếu muốn thay đổi.',
    );
  }

  if (isSettledEntry(entry, cutoff)) {
    throw new ApiError(
      409,
      'LOCKED_PERIOD',
      `Khoản ngày ${entry.date} thuộc kỳ đã chốt (đến ${cutoff!.date}). Huỷ chốt kỳ ${cutoff!.date} để xoá.`,
    );
  }

  const { entries } = await getCollections();
  const now = new Date();
  await entries.updateOne({ _id: entry._id, deletedAt: null }, { $set: { deletedAt: now, updatedAt: now } });

  return json({ ok: true, deletedId: entry._id.toString() });
});
