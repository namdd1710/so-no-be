/**
 * lib/ledger.ts — trái tim của app (BRIEF §5, §15).
 *
 * Toàn bộ hàm ở đây là hàm THUẦN (pure): không I/O, không phụ thuộc Mongo.
 * Mọi tổng số đều tính lại từ `entries`; `settlement.amount` chỉ là snapshot
 * lịch sử (nguyên tắc vàng: không bao giờ lệch sổ).
 *
 * Ngày luôn là CHUỖI `YYYY-MM-DD` để tránh lệch múi giờ.
 * So sánh ngày dùng so sánh chuỗi (an toàn với định dạng ISO).
 */

export const TIME_ZONE = 'Asia/Ho_Chi_Minh';

/** Chiều giao dịch độc lập với cách nhập một ngày/khoảng ngày. */
export type EntryKind = 'debt' | 'deduction';

export type LedgerEntry = {
  date: string; // YYYY-MM-DD
  amount: number; // Độ lớn dương; khoản cũ có thể lưu số âm.
  entryKind?: EntryKind;
  /**
   * Thời điểm tạo khoản. Cần để biết khoản cùng ngày chốt được tạo TRƯỚC hay
   * SAU lúc chốt — tạo sau thì vẫn là nợ mới, không thuộc kỳ đã chốt.
   */
  createdAt?: Date | string | null;
};

/** Khoản cũ chưa có loại: số âm là khoản trừ, số dương là khoản nợ. */
export function entryKindOf(entry: Pick<LedgerEntry, 'amount' | 'entryKind'>): EntryKind {
  return entry.entryKind ?? (entry.amount < 0 ? 'deduction' : 'debt');
}

/** Chỉ phép tính số dư dùng dấu; số nhập và JSON luôn là độ lớn dương. */
export function signedEntryAmount(entry: Pick<LedgerEntry, 'amount' | 'entryKind'>): number {
  return Math.abs(entry.amount) * (entryKindOf(entry) === 'deduction' ? -1 : 1);
}

export function entryTotals(entries: Pick<LedgerEntry, 'amount' | 'entryKind'>[]) {
  let debtTotal = 0;
  let deductionTotal = 0;
  for (const entry of entries) {
    if (entryKindOf(entry) === 'deduction') deductionTotal += Math.abs(entry.amount);
    else debtTotal += Math.abs(entry.amount);
  }
  return { debtTotal, deductionTotal, total: debtTotal - deductionTotal };
}

export type SettlementLike = {
  periodStart: string | null;
  periodEnd: string;
  amount: number;
  entryCount: number;
  status: 'active' | 'void';
};

/** Hai trường này xác định mốc chốt W (thêm `createdAt` để biết giờ chốt). */
export type WatermarkSource = {
  periodEnd: string;
  status: 'active' | 'void';
  createdAt?: Date | string | null;
};

/**
 * Mốc chốt: ngày chốt + thời điểm chốt.
 *
 * Chỉ so theo ngày thì mọi khoản của ngày chốt đều bị khoá, kể cả khoản con nợ
 * vay lại vào buổi tối cùng ngày. Vì vậy mốc chốt giữ cả `at` (lúc tạo
 * settlement): khoản cùng ngày tạo sau `at` vẫn tính là nợ chưa trả.
 * `at = null` với settlement cũ chưa có giờ → so theo ngày như trước.
 */
export type Watermark = {
  date: string;
  at: Date | null;
};

/* ------------------------------------------------------------------ */
/* Ngày                                                                */
/* ------------------------------------------------------------------ */

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `YYYY-MM-DD` hợp lệ và là ngày có thật trên lịch (chặn 31/09). */
export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = ISO_DATE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12) return false;
  if (day < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

/** `YYYY-MM` hợp lệ. */
export function isValidMonth(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

/** Hôm nay theo Asia/Ho_Chi_Minh, dạng `YYYY-MM-DD`. */
export function todayInTimeZone(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** `YYYY-MM-DD` -> `2026-11-10` (không đổi, giữ đúng ngữ nghĩa chuỗi). */
export function monthOf(isoDate: string): string {
  return isoDate.slice(0, 7);
}

/** Cộng/trừ số ngày trên lịch UTC, trả về `YYYY-MM-DD`. */
export function addDaysIso(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yyyy = utc.getUTCFullYear();
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/** Số ngày tối đa cho một lần thêm theo khoảng (chặn bấm nhầm 10 năm). */
export const MAX_RANGE_DAYS = 366;

/** Số ngày trong khoảng [from, to], tính cả hai đầu. */
export function daysInRange(from: string, to: string): number {
  let count = 0;
  for (let date = from; date <= to; date = addDaysIso(date, 1)) count += 1;
  return count;
}

/**
 * Danh sách ngày `YYYY-MM-DD` trong [from, to], tăng dần.
 * Dùng để thêm cùng một khoản cho từng ngày của một khoảng.
 */
export function dateRangeList(from: string, to: string, maxDays: number = MAX_RANGE_DAYS): string[] {
  const dates: string[] = [];
  for (let date = from; date <= to && dates.length < maxDays; date = addDaysIso(date, 1)) {
    dates.push(date);
  }
  return dates;
}

/* ------------------------------------------------------------------ */
/* Tổng theo khoảng ngày                                               */
/* ------------------------------------------------------------------ */

/** Σ amount của các entry CHƯA chốt và có `date <= to`. */
export function sumRange(entries: LedgerEntry[], watermark: Watermark | null, to: string): number {
  let total = 0;
  for (const entry of entries) {
    if (entry.date > to) continue;
    if (isSettledEntry(entry, watermark)) continue;
    total += signedEntryAmount(entry);
  }
  return total;
}

/** Số entry CHƯA chốt và có `date <= to`. */
export function countRange(entries: LedgerEntry[], watermark: Watermark | null, to: string): number {
  let count = 0;
  for (const entry of entries) {
    if (entry.date > to) continue;
    if (isSettledEntry(entry, watermark)) continue;
    count += 1;
  }
  return count;
}

/** Các entry CHƯA chốt và có `date <= to`, sắp xếp mới nhất trước. */
export function entriesInRange<T extends LedgerEntry>(entries: T[], watermark: Watermark | null, to: string): T[] {
  return entries
    .filter((entry) => entry.date <= to && !isSettledEntry(entry, watermark))
    .sort((a, b) => b.date.localeCompare(a.date));
}

/* ------------------------------------------------------------------ */
/* Mốc chốt (watermark) W                                              */
/* ------------------------------------------------------------------ */

/** Đổi Date/chuỗi ISO sang mili giây; không đọc được thì trả null. */
function toMs(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Settlement đang active, sắp theo periodEnd tăng dần (cùng ngày thì lần sau thắng). */
export function activeSettlements<T extends WatermarkSource>(settlements: T[]): T[] {
  return settlements
    .filter((s) => s.status === 'active')
    .sort((a, b) => a.periodEnd.localeCompare(b.periodEnd) || (toMs(a.createdAt) ?? 0) - (toMs(b.createdAt) ?? 0));
}

/** Settlement active mới nhất (kỳ gần nhất đã chốt). */
export function latestActiveSettlement<T extends WatermarkSource>(settlements: T[]): T | null {
  const active = activeSettlements(settlements);
  return active.length > 0 ? active[active.length - 1] : null;
}

/** `W = periodEnd` của settlement active mới nhất, hoặc `null` nếu chưa chốt lần nào. */
export function watermarkOf(settlements: WatermarkSource[]): string | null {
  return watermarkCutoff(settlements)?.date ?? null;
}

/** Mốc chốt kèm thời điểm chốt (dùng cho mọi phép tính sổ). */
export function watermarkCutoff(settlements: WatermarkSource[]): Watermark | null {
  const latest = latestActiveSettlement(settlements);
  if (!latest) return null;
  const ms = toMs(latest.createdAt);
  return { date: latest.periodEnd, at: ms === null ? null : new Date(ms) };
}

/* ------------------------------------------------------------------ */
/* Hai hàm cốt lõi (BRIEF §15)                                          */
/* ------------------------------------------------------------------ */

/**
 * Khoản đã nằm trong kỳ chốt chưa?
 *
 * - ngày trước mốc chốt → đã chốt;
 * - ngày sau mốc chốt → chưa chốt;
 * - ĐÚNG ngày mốc chốt → chỉ tính là đã chốt khi khoản được tạo trước lúc
 *   chốt. Vay thêm buổi tối cùng ngày chốt vẫn là nợ mới.
 */
export function isSettledEntry(
  entry: Pick<LedgerEntry, 'date' | 'createdAt'>,
  watermark: Watermark | null,
): boolean {
  if (!watermark) return false;
  if (entry.date !== watermark.date) return entry.date < watermark.date;
  if (!watermark.at) return true; // settlement cũ không có giờ chốt
  const createdAt = toMs(entry.createdAt);
  if (createdAt === null) return true; // không rõ giờ tạo → coi như trước lúc chốt
  return createdAt <= watermark.at.getTime();
}

/** Tổng CHƯA thanh toán: các entry chưa chốt và `date <= today`. */
export function unsettled(entries: LedgerEntry[], watermark: Watermark | null, today: string): number {
  return sumRange(entries, watermark, today);
}

/** Tổng sẽ chốt nếu chốt vào ngày `d`: các entry chưa chốt và `date <= d`. */
export function settleAmount(entries: LedgerEntry[], watermark: Watermark | null, d: string): number {
  return sumRange(entries, watermark, d);
}

/** Số khoản sẽ chốt nếu chốt vào ngày `d`. */
export function settleCount(entries: LedgerEntry[], watermark: Watermark | null, d: string): number {
  return countRange(entries, watermark, d);
}

/* ------------------------------------------------------------------ */
/* Nhóm theo ngày / tháng / danh mục                                   */
/* ------------------------------------------------------------------ */

export type DayGroup<T extends LedgerEntry = LedgerEntry> = {
  date: string;
  total: number;
  debtTotal: number;
  deductionTotal: number;
  count: number;
  entries: T[];
};

/** Nhóm entry theo ngày, mới nhất trên cùng. */
export function groupByDate<T extends LedgerEntry>(entries: T[]): DayGroup<T>[] {
  const map = new Map<string, T[]>();
  for (const entry of entries) {
    const bucket = map.get(entry.date);
    if (bucket) bucket.push(entry);
    else map.set(entry.date, [entry]);
  }
  return [...map.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([date, list]) => ({
      date,
      ...entryTotals(list),
      count: list.length,
      entries: list,
    }));
}

export type LedgerStatus = 'unsettled' | 'settled' | 'all';

export type LedgerListFilter = {
  status: LedgerStatus;
  month: string | null;
  from: string | null;
  to: string | null;
  today: string;
  watermark: Watermark | null;
};

/** Lọc entry theo status + tháng/khoảng ngày (range thắng month). */
export function filterEntriesByLedgerQuery<T extends LedgerEntry>(entries: T[], filter: LedgerListFilter): T[] {
  let list = entries;

  if (filter.status === 'unsettled') {
    list = list.filter((e) => e.date <= filter.today && !isSettledEntry(e, filter.watermark));
  } else if (filter.status === 'settled') {
    if (filter.watermark === null) return [];
    list = list.filter((e) => isSettledEntry(e, filter.watermark));
  }

  const hasRange = Boolean(filter.from || filter.to);
  if (hasRange) {
    list = list.filter((e) => {
      if (filter.from && e.date < filter.from) return false;
      if (filter.to && e.date > filter.to) return false;
      return true;
    });
  } else if (filter.month) {
    list = list.filter((e) => e.date.startsWith(filter.month!));
  }

  return list;
}

/** Phân trang theo folder ngày; page ngoài biên bị kẹp về trang hợp lệ. */
export function paginateDayGroups<T extends LedgerEntry>(
  groups: DayGroup<T>[],
  page: number,
  pageSize: number,
): { groups: DayGroup<T>[]; pagination: { page: number; pageSize: number; totalGroups: number; totalPages: number } } {
  const totalGroups = groups.length;
  const totalPages = totalGroups === 0 ? 0 : Math.ceil(totalGroups / pageSize);
  const safePage = totalPages === 0 ? 1 : Math.min(Math.max(page, 1), totalPages);
  const start = (safePage - 1) * pageSize;
  return {
    groups: groups.slice(start, start + pageSize),
    pagination: { page: safePage, pageSize, totalGroups, totalPages },
  };
}

/** Tổng các entry thuộc một tháng `YYYY-MM`. */
export function monthTotal(entries: LedgerEntry[], month: string): number {
  let total = 0;
  for (const entry of entries) {
    if (entry.date.startsWith(month)) total += signedEntryAmount(entry);
  }
  return total;
}

export type CategoryTotal = { category: string; total: number; count: number };

/** Tổng theo danh mục, lớn nhất trước. */
export function totalsByCategory(entries: LedgerEntry[] & { category?: string }[]): CategoryTotal[] {
  const map = new Map<string, { total: number; count: number }>();
  for (const entry of entries as (LedgerEntry & { category?: string })[]) {
    const key = entry.category?.trim() || 'Khác';
    const bucket = map.get(key) ?? { total: 0, count: 0 };
    bucket.total += signedEntryAmount(entry);
    bucket.count += 1;
    map.set(key, bucket);
  }
  return [...map.entries()]
    .map(([category, value]) => ({ category, ...value }))
    .sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
}

/* ------------------------------------------------------------------ */
/* Kiểm tra nghiệp vụ                                                  */
/* ------------------------------------------------------------------ */

export type SettleCheck =
  | { ok: true; periodStart: string | null; periodEnd: string; amount: number; debtTotal: number; deductionTotal: number; entryCount: number; dayCount: number }
  | { ok: false; code: string; message: string };

/**
 * Kiểm tra một lần chốt vào ngày `periodEnd` (BRIEF §5.2, §5.4).
 * Không ghi gì cả — chỉ trả về kết quả tính toán.
 */
export function checkSettlement(
  entries: LedgerEntry[],
  settlements: WatermarkSource[],
  periodEnd: string,
  today: string,
): SettleCheck {
  if (!isValidIsoDate(periodEnd)) {
    return { ok: false, code: 'INVALID_DATE', message: 'Ngày chốt không hợp lệ' };
  }
  if (periodEnd > today) {
    return { ok: false, code: 'FUTURE_DATE', message: 'Ngày chốt không được ở tương lai' };
  }
  const watermark = watermarkCutoff(settlements);
  if (watermark !== null && periodEnd < watermark.date) {
    return {
      ok: false,
      code: 'BEFORE_WATERMARK',
      message: `Ngày chốt phải sau mốc chốt gần nhất (${watermark.date})`,
    };
  }
  const periodEntries = entriesInRange(entries, watermark, periodEnd);
  const entryCount = periodEntries.length;
  if (entryCount === 0) {
    return { ok: false, code: 'EMPTY_PERIOD', message: 'Không có khoản nào trong kỳ' };
  }
  const totals = entryTotals(periodEntries);
  return {
    ok: true,
    periodStart: watermark?.date ?? null,
    periodEnd,
    amount: totals.total,
    debtTotal: totals.debtTotal,
    deductionTotal: totals.deductionTotal,
    entryCount,
    dayCount: new Set(periodEntries.map((entry) => entry.date)).size,
  };
}

/**
 * Kiểm tra thêm/sửa một khoản ở ngày `date` khi đã có mốc chốt.
 * Khoản thuộc kỳ đã chốt thì phải huỷ chốt trước — trừ khoản được tạo SAU lúc
 * chốt trong đúng ngày chốt (`createdAt`), vì đó là nợ phát sinh sau khi chốt.
 */
export function checkEntryWritable(
  date: string,
  watermark: Watermark | null,
  createdAt?: Date | string | null,
): SettleCheck | { ok: true } {
  if (isSettledEntry({ date, createdAt }, watermark)) {
    return {
      ok: false,
      code: 'LOCKED_PERIOD',
      message: `Khoản này thuộc kỳ đã chốt (đến ${watermark!.date}). Huỷ chốt kỳ ${watermark!.date} để sửa.`,
    };
  }
  return { ok: true };
}
