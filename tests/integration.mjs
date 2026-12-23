/**
 * tests/integration.mjs — kiểm thử API đầu-cuối với MongoDB in-memory.
 *
 *   node tests/integration.mjs
 *
 * Tự bật MongoMemoryReplSet (để có transaction như Atlas) + `next dev`,
 * rồi chạy kịch bản BRIEF §12 qua HTTP thật.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { MongoClient, ObjectId } from 'mongodb';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = Number(process.env.SO_NO_TEST_PORT ?? 3101);
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'matkhau-test-123';
const NEW_PASSWORD = 'matkhau-moi-456';
const RECOVERY_KEY = 'khoa-khoi-phuc-test-2026';

let failures = 0;
function check(label, condition, extra) {
  if (condition) {
    console.log(`  ✓ ${label}`);
  } else {
    failures += 1;
    console.error(`  ✗ ${label}`, extra === undefined ? '' : JSON.stringify(extra));
  }
}

let cookie = '';

async function api(method, path, body, options = {}) {
  const headers = { Origin: options.origin ?? ORIGIN };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.cookie !== undefined ? options.cookie : cookie) headers.Cookie = options.cookie ?? cookie;
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = response.headers.getSetCookie?.() ?? [];
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: response.status, json, setCookie, headers: response.headers };
}

function todayVN() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// Các biến môi trường truyền cho process được ưu tiên hơn `.env.local`.
// Không dời/sửa cấu hình thật của project trong lúc kiểm thử.
const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
const uri = mongo.getUri();
console.log('Mongo in-memory:', uri);
const fixtureClient = new MongoClient(uri);
const fixtureDebtors = fixtureClient.db('so_no_test').collection('debtors');

const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '-p', String(PORT)], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    MONGODB_URI: uri,
    MONGODB_DB: 'so_no_test',
    MONGODB_DNS_SERVERS: '',
    ADMIN_PASSWORD: PASSWORD,
    ADMIN_RECOVERY_KEY: RECOVERY_KEY,
    SESSION_SECRET: randomBytes(32).toString('hex'),
    ALLOWED_ORIGINS: ORIGIN,
    NODE_ENV: 'development',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

const logs = [];
server.stdout.on('data', (chunk) => logs.push(chunk.toString()));
server.stderr.on('data', (chunk) => logs.push(chunk.toString()));

async function waitForReady() {
  for (let i = 0; i < 90; i += 1) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      if (response.status === 200) return true;
    } catch {
      /* chưa lên */
    }
    await sleep(1000);
  }
  return false;
}

try {
  const ready = await waitForReady();
  if (!ready) {
    console.error('Server không khởi động được. Log:\n', logs.join(''));
    process.exit(1);
  }
  console.log('\n=== Auth ===');
  const noOrigin = await api('POST', '/api/auth/login', { password: PASSWORD }, { origin: 'http://evil.example' });
  check('login từ origin lạ bị chặn 403', noOrigin.status === 403, noOrigin.json);

  const wrong = await api('POST', '/api/auth/login', { password: 'sai-mat-khau' });
  check('mật khẩu sai → 401', wrong.status === 401, wrong.json);

  const login = await api('POST', '/api/auth/login', { password: PASSWORD });
  check('đăng nhập đúng → 200 + Set-Cookie', login.status === 200 && login.setCookie.length > 0, login.json);
  const setCookieHeader = login.setCookie[0] ?? '';
  check('cookie HttpOnly + SameSite=Lax', /HttpOnly/i.test(setCookieHeader) && /SameSite=Lax/i.test(setCookieHeader), setCookieHeader);
  cookie = setCookieHeader.split(';')[0];

  const anon = await api('GET', '/api/debtors', undefined, { cookie: '' });
  check('chưa đăng nhập → 401', anon.status === 401, anon.json);

  console.log('\n=== Con nợ ===');
  const created = await api('POST', '/api/debtors', { name: 'Nguyễn Văn A', phone: '0901234567', note: 'nội bộ' });
  check('tạo con nợ → 201', created.status === 201, created.json);
  const debtor = created.json.debtor;
  check('accessCode dài 12 ký tự Base32', /^[0-9A-HJKMNP-TV-Z]{12}$/.test(debtor.accessCode), debtor.accessCode);
  check('không trả shareUrl (FE tự dựng link từ origin)', !('shareUrl' in debtor), debtor);

  const noOriginCreate = await api('POST', '/api/debtors', { name: 'X' }, { origin: 'http://evil.example' });
  check('tạo từ origin lạ → 403', noOriginCreate.status === 403, noOriginCreate.json);

  const noName = await api('POST', '/api/debtors', { name: '   ' });
  check('thiếu tên → 400', noName.status === 400, noName.json);

  const immut = await api('PATCH', `/api/debtors/${debtor.id}`, { accessCode: 'HACKHACKHACK' });
  check('đổi accessCode → 400 ACCESS_CODE_IMMUTABLE', immut.status === 400 && immut.json?.error?.code === 'ACCESS_CODE_IMMUTABLE', immut.json);

  console.log('\n=== Khoản phát sinh ===');
  const today = todayVN();
  const yesterday = (() => {
    const d = new Date(`${today}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  })();

  const e1 = await api('POST', `/api/debtors/${debtor.id}/entries`, { date: yesterday, category: 'Mua cơm', amount: '35.000' });
  check('thêm khoản (số có dấu chấm) → 201', e1.status === 201, e1.json);
  check('parse "35.000" = 35000', e1.json?.entry?.amount === 35000, e1.json?.entry);

  const e2 = await api('POST', `/api/debtors/${debtor.id}/entries`, { date: yesterday, category: 'Mua thuốc', amount: 120000 });
  check('thêm khoản ngày hôm qua → 201', e2.status === 201, e2.json);

  const future = await api('POST', `/api/debtors/${debtor.id}/entries`, { date: '2099-01-01', category: 'Tương lai', amount: 1000 });
  check('ngày tương lai → 400', future.status === 400, future.json);

  const badDate = await api('POST', `/api/debtors/${debtor.id}/entries`, { date: '2026-09-31', category: 'Sai', amount: 1000 });
  check('ngày 31/09 → 400', badDate.status === 400, badDate.json);

  const zero = await api('POST', `/api/debtors/${debtor.id}/entries`, { date: today, category: 'Zero', amount: 0 });
  check('số tiền 0 → 400', zero.status === 400, zero.json);

  const negative = await api('POST', `/api/debtors/${debtor.id}/entries`, { date: today, category: 'Trả trước', amount: -20000, entryKind: 'debt' });
  check('client có loại tường minh nhập âm bị từ chối → 400', negative.status === 400, negative.json);
  const deduction = await api('POST', `/api/debtors/${debtor.id}/entries`, { date: today, category: 'Trả trước', amount: 20000, entryKind: 'deduction' });
  check('khoản trừ nhập số dương → 201', deduction.status === 201 && deduction.json?.entry?.amount === 20000 && deduction.json?.entry?.entryKind === 'deduction', deduction.json);
  check('tổng tạo khoản trừ tự mang dấu âm', deduction.json?.createdTotal === -20000 && deduction.json?.createdDeduction === 20000, deduction.json);

  const ledger = await api('GET', `/api/debtors/${debtor.id}`);
  check('tổng chưa trả = 35000 + 120000 - 20000', ledger.json?.totals?.unsettled === 135000, ledger.json?.totals);
  check('nhóm theo ngày, mới nhất trước', ledger.json?.groups?.[0]?.date === today, ledger.json?.groups?.map((g) => g.date));
  check('tổng tách nợ 155000 và khoản trừ 20000', ledger.json?.totals?.unsettledDebt === 155000 && ledger.json?.totals?.unsettledDeduction === 20000, ledger.json?.totals);

  console.log('\n=== Trang công khai ===');
  const pub = await api('GET', `/api/public/${debtor.accessCode}`, undefined, { cookie: '' });
  check('mở link công khai không cần cookie → 200', pub.status === 200, pub.json);
  check('công khai hiển thị đúng tổng', pub.json?.totals?.unsettled === 135000, pub.json?.totals);
  check('KHÔNG lộ số điện thoại', !JSON.stringify(pub.json).includes('0901234567'), pub.json);
  check('KHÔNG lộ ghi chú nội bộ', !JSON.stringify(pub.json).includes('nội bộ'), pub.json);
  check('header no-store', (pub.headers.get('cache-control') ?? '').includes('no-store'), pub.headers.get('cache-control'));

  const badCode = await api('GET', '/api/public/AAAAAAAAAAAA', undefined, { cookie: '' });
  check('mã sai → 404', badCode.status === 404, badCode.json);
  const badShape = await api('GET', '/api/public/abc', undefined, { cookie: '' });
  check('mã sai định dạng → 404 giống nhau', badShape.status === 404, badShape.json);

  console.log('\n=== Chốt thanh toán ===');
  const preview = await api('GET', `/api/debtors/${debtor.id}`);
  check('settlePreview = tổng kỳ', preview.json?.totals?.settlePreview === 135000, preview.json?.totals);

  // Chốt kỳ (null → hôm qua], đúng mô hình của BRIEF: W ≤ D ≤ T
  const settle = await api('POST', `/api/debtors/${debtor.id}/settle`, { periodEnd: yesterday, expectedWatermark: '' });
  check('chốt kỳ đến hôm qua → 201', settle.status === 201, settle.json);
  check('settlement.amount = 155000', settle.json?.settlement?.amount === 155000, settle.json?.settlement);
  check('entryCount = 2', settle.json?.settlement?.entryCount === 2, settle.json?.settlement);
  check('periodStart = null (kỳ đầu)', settle.json?.settlement?.periodStart === null, settle.json?.settlement);

  const afterSettle = await api('GET', `/api/debtors/${debtor.id}`);
  check('sau chốt, chưa trả chỉ còn khoản sau mốc = -20000', afterSettle.json?.totals?.unsettled === -20000, afterSettle.json?.totals);
  check('W = ngày chốt', afterSettle.json?.watermark === yesterday, afterSettle.json?.watermark);
  check('khoản trong kỳ đã chốt bị khoá sửa', afterSettle.json?.entries?.filter((e) => e.date <= yesterday).every((e) => e.editable === false), afterSettle.json?.entries?.map((e) => [e.date, e.editable]));

  const doubleClick = await api('POST', `/api/debtors/${debtor.id}/settle`, { periodEnd: yesterday });
  check('chốt lần 2 (kỳ rỗng) → 409', doubleClick.status === 409, doubleClick.json);

  const editLocked = await api('PATCH', `/api/entries/${e2.json.entry.id}`, { amount: 1 });
  check('sửa khoản đã chốt → 409 LOCKED_PERIOD', editLocked.status === 409 && editLocked.json?.error?.code === 'LOCKED_PERIOD', editLocked.json);

  const deleteLocked = await api('DELETE', `/api/entries/${e2.json.entry.id}`);
  check('xoá khoản đã chốt → 409', deleteLocked.status === 409, deleteLocked.json);

  const twoDaysAgo = (() => {
    const d = new Date(`${yesterday}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  })();
  const backdated = await api('POST', `/api/debtors/${debtor.id}/entries`, { date: twoDaysAgo, category: 'Cũ', amount: 5000 });
  check('thêm khoản trước kỳ đã chốt → 409', backdated.status === 409, backdated.json);

  // Sáng chốt, tối cùng ngày vay tiếp: khoản tạo SAU lúc chốt vẫn hợp lệ.
  const sameDay = await api('POST', `/api/debtors/${debtor.id}/entries`, { date: yesterday, category: 'Vay thêm', amount: 7000 });
  check('thêm khoản cùng ngày chốt (tạo sau lúc chốt) → 201', sameDay.status === 201, sameDay.json);
  const afterSameDay = await api('GET', `/api/debtors/${debtor.id}`);
  check('khoản tối hôm chốt vẫn nằm trong chưa trả = -20000 + 7000', afterSameDay.json?.totals?.unsettled === -13000, afterSameDay.json?.totals);
  check(
    'khoản tạo sau lúc chốt vẫn sửa/xoá được',
    afterSameDay.json?.entries?.find((e) => e.id === sameDay.json?.entry?.id)?.editable === true,
    afterSameDay.json?.entries?.map((e) => [e.date, e.editable]),
  );
  const removedSameDay = await api('DELETE', `/api/entries/${sameDay.json.entry.id}`);
  check('xoá khoản tạo sau lúc chốt → 200', removedSameDay.status === 200, removedSameDay.json);

  const staleSettle = await api('POST', `/api/debtors/${debtor.id}/settle`, { periodEnd: today, expectedWatermark: '' });
  check('chốt với watermark cũ → 409 STALE_WATERMARK', staleSettle.status === 409 && staleSettle.json?.error?.code === 'STALE_WATERMARK', staleSettle.json);

  console.log('\n=== Sau chốt: khoản mới ===');
  const e3 = await api('POST', `/api/debtors/${debtor.id}/entries`, { date: today, category: 'Mua cơm', amount: 30000 });
  check('thêm khoản sau mốc chốt → 201', e3.status === 201, e3.json);
  const afterNew = await api('GET', `/api/debtors/${debtor.id}`);
  check('chưa trả chỉ còn khoản sau mốc = 10000', afterNew.json?.totals?.unsettled === 10000, afterNew.json?.totals);

  const pubAfter = await api('GET', `/api/public/${debtor.accessCode}`, undefined, { cookie: '' });
  check('link công khai khớp admin đến từng đồng', pubAfter.json?.totals?.unsettled === 10000, pubAfter.json?.totals);
  check('công khai có lịch sử đã trả', pubAfter.json?.settlements?.length === 1 && pubAfter.json.settlements[0].amount === 155000, pubAfter.json?.settlements);
  check('công khai có watermark = ngày chốt', pubAfter.json?.watermark === yesterday, pubAfter.json?.watermark);

  console.log('\n=== Mã truy cập không đổi ===');
  const renamed = await api('PATCH', `/api/debtors/${debtor.id}`, { name: 'Nguyễn Văn A (đổi tên)' });
  check('sửa tên → mã không đổi', renamed.json?.debtor?.accessCode === debtor.accessCode, renamed.json?.debtor);

  const voided = await api('POST', `/api/settlements/${settle.json.settlement.id}`, { reason: 'Ghi nhầm' });
  check('huỷ chốt → 200', voided.status === 200, voided.json);
  check('W quay về null', voided.json?.watermark === null, voided.json);

  const afterVoid = await api('GET', `/api/debtors/${debtor.id}`);
  check('huỷ chốt → chưa trả trở lại 165000', afterVoid.json?.totals?.unsettled === 165000, afterVoid.json?.totals);
  check('settlement lưu status void (không xoá)', afterVoid.json?.settlements?.[0]?.status === 'void', afterVoid.json?.settlements?.[0]);
  check('voidReason được lưu', afterVoid.json?.settlements?.[0]?.voidReason === 'Ghi nhầm', afterVoid.json?.settlements?.[0]);

  const voidTwice = await api('POST', `/api/settlements/${settle.json.settlement.id}`, { reason: 'lần 2' });
  check('huỷ chốt 2 lần → 409', voidTwice.status === 409, voidTwice.json);

  const editAfterVoid = await api('PATCH', `/api/entries/${e2.json.entry.id}`, { amount: 120000 });
  check('huỷ chốt xong thì sửa lại được', editAfterVoid.status === 200, editAfterVoid.json);

  console.log('\n=== Lọc tháng & xoá mềm ===');
  const month = today.slice(0, 7);
  const filtered = await api('GET', `/api/debtors/${debtor.id}?month=${month}`);
  check('lọc tháng trả về groups của tháng', filtered.json?.groups?.every((g) => g.date.startsWith(month)), null);
  const emptyMonth = await api('GET', `/api/debtors/${debtor.id}?month=2020-01`);
  check('tháng rỗng → 200, không lỗi', emptyMonth.status === 200 && emptyMonth.json.entries.length === 0, emptyMonth.json);

  const del = await api('DELETE', `/api/entries/${e1.json.entry.id}`);
  check('xoá mềm → 200', del.status === 200, del.json);
  const afterDelete = await api('GET', `/api/debtors/${debtor.id}`);
  check('khoản đã xoá biến khỏi tổng', afterDelete.json?.totals?.unsettled === 130000, afterDelete.json?.totals);

  console.log('\n=== Hẹn trả kết thúc khi tất toán ===');
  const scheduled = await api('POST', '/api/debtors', { name: 'Hẹn trả — tất toán', dueDate: yesterday });
  const scheduledId = scheduled.json.debtor.id;
  const scheduledPath = `/api/debtors/${scheduledId}`;
  const scheduledFilter = { _id: new ObjectId(scheduledId) };
  const rangeDebt = await api('POST', `${scheduledPath}/entries`, {
    fromDate: twoDaysAgo, toDate: yesterday, category: 'Nợ theo khoảng', amount: 100000,
  });
  check('thêm khoản theo khoảng có hẹn đã quá hạn → 201', rangeDebt.status === 201, rangeDebt.json);
  const beforePayoff = await api('GET', scheduledPath);
  check('chưa tất toán vẫn giữ ngày hẹn', beforePayoff.json?.debtor?.dueDate === yesterday, beforePayoff.json?.debtor);

  // Chốt ngày cũ cũng phải xóa hẹn nếu toàn bộ sổ đã hết nợ.
  const payoff = await api('POST', `${scheduledPath}/settle`, { periodEnd: yesterday });
  check('chốt hết khoản theo khoảng → 201', payoff.status === 201, payoff.json);
  const afterPayoff = await api('GET', `${scheduledPath}?month=2020-01`);
  check('tất toán về 0 → không còn ngày hẹn, kể cả khi lọc tháng rỗng',
    afterPayoff.json?.totals?.unsettled === 0 && afterPayoff.json?.debtor?.dueDate === null, afterPayoff.json);
  const paidStored = await fixtureDebtors.findOne(scheduledFilter);
  check('ngày hẹn được xóa trong DB khi chốt, không chỉ ẩn trên giao diện', paidStored?.dueDate === null, paidStored);
  const paidList = await api('GET', '/api/debtors');
  check('danh sách con nợ cũng hết hẹn sau tất toán',
    paidList.json?.debtors?.find((d) => d.id === scheduledId)?.dueDate === null, paidList.json);

  const borrowAgain = await api('POST', `${scheduledPath}/entries`, { date: yesterday, category: 'Vay lại cùng ngày chốt', amount: 25000 });
  check('vay lại cùng ngày sau tất toán → 201', borrowAgain.status === 201, borrowAgain.json);
  const afterBorrow = await api('GET', scheduledPath);
  check('khoản mới không dùng lại hẹn cũ',
    afterBorrow.json?.totals?.unsettled === 25000 && afterBorrow.json?.debtor?.dueDate === null, afterBorrow.json);
  const newDueDate = new Date(`${today}T12:00:00Z`);
  newDueDate.setUTCDate(newDueDate.getUTCDate() + 14);
  const nextDue = newDueDate.toISOString().slice(0, 10);
  const rescheduled = await api('PATCH', scheduledPath, { dueDate: nextDue });
  check('có thể đặt lịch hẹn mới cho khoản mới', rescheduled.json?.debtor?.dueDate === nextDue, rescheduled.json);
  const afterReschedule = await api('GET', scheduledPath);
  check('lịch hẹn mới được giữ sau tải lại', afterReschedule.json?.debtor?.dueDate === nextDue, afterReschedule.json);
  await api('POST', `${scheduledPath}/settle`, { periodEnd: yesterday });

  // Mô phỏng sổ đã tất toán bằng phiên bản cũ nhưng còn lưu hẹn quá hạn.
  async function staleDueDate() {
    await fixtureDebtors.updateOne(scheduledFilter, { $set: { dueDate: yesterday }, $unset: { dueDateUpdatedAt: '' } });
  }
  await staleDueDate();
  const legacyDetail = await api('GET', scheduledPath);
  check('sổ đã tất toán trước bản sửa cũng ngừng báo hẹn cũ', legacyDetail.json?.debtor?.dueDate === null, legacyDetail.json);
  check('đọc sổ cũ sửa luôn hẹn lỗi trong DB', (await fixtureDebtors.findOne(scheduledFilter))?.dueDate === null);
  await staleDueDate();
  const legacyList = await api('GET', '/api/debtors');
  check('danh sách tự bỏ hẹn cũ ở sổ đã tất toán',
    legacyList.json?.debtors?.find((d) => d.id === scheduledId)?.dueDate === null, legacyList.json);
  await staleDueDate();
  const legacyBorrow = await api('POST', `${scheduledPath}/entries`, { date: today, category: 'Vay lại không mở sổ trước', amount: 40000 });
  const legacyBorrowLedger = await api('GET', scheduledPath);
  check('sổ cũ vay tiếp trực tiếp cũng không hồi sinh hẹn cũ',
    legacyBorrow.status === 201 && legacyBorrowLedger.json?.totals?.unsettled === 40000 && legacyBorrowLedger.json?.debtor?.dueDate === null,
    legacyBorrowLedger.json);
  await api('POST', `${scheduledPath}/settle`, { periodEnd: today });
  await api('PATCH', scheduledPath, { dueDate: nextDue });
  const plannedDate = await api('GET', scheduledPath);
  const plannedList = await api('GET', '/api/debtors');
  check('hẹn mới đặt sau tất toán được giữ, kể cả trước khi ghi khoản tiếp theo',
    plannedDate.json?.debtor?.dueDate === nextDue && plannedList.json?.debtors?.find((d) => d.id === scheduledId)?.dueDate === nextDue,
    plannedDate.json);
  await api('POST', `${scheduledPath}/entries`, { date: today, category: 'Khoản đã hẹn mới', amount: 30000 });
  check('thêm khoản tiếp theo giữ đúng hẹn mới', (await api('GET', scheduledPath)).json?.debtor?.dueDate === nextDue);

  console.log('\n=== Còn dư nợ thì giữ lịch hẹn ===');
  const partlyScheduled = await api('POST', '/api/debtors', { name: 'Hẹn trả — còn dư nợ', dueDate: yesterday });
  const partialPath = `/api/debtors/${partlyScheduled.json.debtor.id}`;
  await api('POST', `${partialPath}/entries`, { date: yesterday, category: 'Khoản kỳ cũ', amount: 100000 });
  await api('POST', `${partialPath}/entries`, { date: today, category: 'Khoản sau ngày chốt', amount: 50000 });
  await api('POST', `${partialPath}/settle`, { periodEnd: yesterday });
  const olderPeriodPaid = await api('GET', `${partialPath}?to=${yesterday}`);
  check('trả đủ kỳ cũ nhưng còn khoản sau ngày chốt → giữ hẹn',
    olderPeriodPaid.json?.totals?.unsettled === 50000 && olderPeriodPaid.json?.debtor?.dueDate === yesterday, olderPeriodPaid.json);
  const partialPayment = await api('POST', `${partialPath}/settle`, { periodEnd: today, amount: 20000 });
  const afterPartialPayment = await api('GET', partialPath);
  check('trả một phần còn 30000 → giữ hẹn cho khoản còn nợ',
    partialPayment.status === 201 && afterPartialPayment.json?.totals?.unsettled === 30000 && afterPartialPayment.json?.debtor?.dueDate === yesterday,
    afterPartialPayment.json);
  const invalidPayment = await api('POST', `${partialPath}/settle`, { periodEnd: today, amount: 40000 });
  check('chốt thất bại không làm mất lịch hẹn', invalidPayment.status === 409 && (await api('GET', partialPath)).json?.debtor?.dueDate === yesterday, invalidPayment.json);
  await api('POST', `${partialPath}/settle`, { periodEnd: today });
  const afterFinalPayment = await api('GET', partialPath);
  check('trả hết khoản còn nợ → xóa hẹn',
    afterFinalPayment.json?.totals?.unsettled === 0 && afterFinalPayment.json?.debtor?.dueDate === null, afterFinalPayment.json);

  const netZero = await api('POST', '/api/debtors', { name: 'Hẹn trả — kỳ tổng bằng 0', dueDate: yesterday });
  const netZeroPath = `/api/debtors/${netZero.json.debtor.id}`;
  await api('POST', `${netZeroPath}/entries`, { date: yesterday, items: [
    { category: 'Nợ', amount: 10000, entryKind: 'debt' }, { category: 'Giảm nợ', amount: 10000, entryKind: 'deduction' },
  ] });
  const netZeroSettlement = await api('POST', `${netZeroPath}/settle`, { periodEnd: yesterday });
  check('chốt kỳ các khoản bù nhau về 0 cũng xóa hẹn',
    netZeroSettlement.status === 201 && (await api('GET', netZeroPath)).json?.debtor?.dueDate === null, netZeroSettlement.json);

  console.log('\n=== Phân loại khoản nợ / khoản trừ ===');
  const typed = await api('POST', '/api/debtors', { name: 'Kiểm thử khoản trừ' });
  const typedId = typed.json.debtor.id;
  const typedPath = `/api/debtors/${typedId}`;
  const typedPublicPath = `/api/public/${typed.json.debtor.accessCode}`;
  const typedItems = await api('POST', `${typedPath}/entries`, {
    fromDate: yesterday, toDate: today, items: [
      { category: 'Nợ mẫu phân loại', unitAmount: 50000, quantity: 2, entryKind: 'debt' },
      { category: 'Đặt đồ ăn giúp', unitAmount: 15000, quantity: 2, entryKind: 'deduction' },
    ],
  });
  check('thêm đồng thời nợ + khoản trừ theo khoảng, tổng đúng 70000',
    typedItems.status === 201 && typedItems.json?.createdTotal === 70000 && typedItems.json?.createdCount === 2, typedItems.json);
  check('loại giao dịch độc lập với loại khoảng ngày', typedItems.json?.entries?.every((e) => e.entryType === 'range' && e.startDate === yesterday && e.amount > 0), typedItems.json);
  const typedDeductionId = typedItems.json.entries[1].id;
  const typedLedger = await api('GET', typedPath);
  const typedPublic = await api('GET', typedPublicPath, undefined, { cookie: '' });
  check('admin và công khai phân rã tổng nợ 100000 - khoản trừ 30000',
    [typedLedger, typedPublic].every((r) => r.json?.totals?.unsettled === 70000 && r.json?.totals?.unsettledDebt === 100000 && r.json?.totals?.unsettledDeduction === 30000), typedPublic.json?.totals);
  check('tổng nhóm ngày dùng dấu và có phân rã', typedLedger.json?.groups?.[0]?.total === 70000 && typedLedger.json?.groups?.[0]?.debtTotal === 100000 && typedLedger.json?.groups?.[0]?.deductionTotal === 30000, typedLedger.json?.groups);
  const typedList = await api('GET', '/api/debtors');
  check('danh sách con nợ tính khoản trừ đúng', typedList.json?.debtors?.find((d) => d.id === typedId)?.unsettled === 70000, typedList.json);
  const filteredTyped = await api('GET', `${typedPath}?month=${today.slice(0, 7)}`);
  check('lọc tháng giữ phân rã tổng trước phân trang', filteredTyped.json?.totals?.monthDebt === 100000 && filteredTyped.json?.totals?.monthDeduction === 30000 && filteredTyped.json?.totals?.monthTotal === 70000, filteredTyped.json?.totals);
  const typedPreview = await api('GET', `${typedPath}/settle?periodEnd=${today}`);
  check('preview chốt tính nợ - trừ trước khi nhận tiền', typedPreview.json?.amount === 70000 && typedPreview.json?.debtTotal === 100000 && typedPreview.json?.deductionTotal === 30000, typedPreview.json);

  const invalidKind = await api('POST', `${typedPath}/entries`, { date: today, category: 'Sai loại', amount: 10000, entryKind: 'refund' });
  const invalidNullKind = await api('PATCH', `/api/entries/${typedDeductionId}`, { entryKind: null });
  const invalidNegativeDeduction = await api('POST', `${typedPath}/entries`, { date: today, category: 'Sai dấu', amount: -10000, entryKind: 'deduction' });
  const invalidEdit = await api('PATCH', `/api/entries/${typedDeductionId}`, { unitAmount: -10000, entryKind: 'deduction' });
  const invalidFraction = await api('POST', `${typedPath}/entries`, { date: today, category: 'Sai số lẻ', amount: 10000.9, entryKind: 'deduction' });
  check('loại không hợp lệ/null, tiền âm và VND thập phân đều bị từ chối', [invalidKind, invalidNullKind, invalidNegativeDeduction, invalidEdit, invalidFraction].every((r) => r.status === 400), [invalidKind.json, invalidNullKind.json, invalidNegativeDeduction.json, invalidEdit.json, invalidFraction.json]);
  const invalidBatch = await api('POST', `${typedPath}/entries`, { date: today, items: [
    { category: 'Không được lưu lẻ', amount: 10000, entryKind: 'debt' },
    { category: 'Lỗi nhập', amount: 0, entryKind: 'deduction' },
  ] });
  check('batch có một khoản sai không lưu khoản nào', invalidBatch.status === 400 && (await api('GET', typedPath)).json?.entries?.length === 2, invalidBatch.json);

  const keptKind = await api('PATCH', `/api/entries/${typedDeductionId}`, { unitAmount: 20000, quantity: 2 });
  check('sửa giá không gửi loại vẫn giữ khoản trừ', keptKind.json?.entry?.entryKind === 'deduction' && keptKind.json?.entry?.amount === 40000 && (await api('GET', typedPath)).json?.totals?.unsettled === 60000, keptKind.json);
  await api('PATCH', `/api/entries/${typedDeductionId}`, { entryKind: 'debt' });
  check('đổi khoản trừ thành nợ đổi đúng chiều số dư', (await api('GET', typedPath)).json?.totals?.unsettled === 140000);
  await api('PATCH', `/api/entries/${typedDeductionId}`, { entryKind: 'deduction' });

  const legacyEntry = await fixtureClient.db('so_no_test').collection('entries').insertOne({
    debtorId: new ObjectId(typedId), date: today, category: 'Khoản âm phiên bản cũ', amount: -5000,
    note: 'Dữ liệu cũ', createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
  });
  const legacyId = legacyEntry.insertedId.toString();
  const legacyTypedLedger = await api('GET', typedPath);
  const legacyTypedPublic = await api('GET', typedPublicPath, undefined, { cookie: '' });
  check('khoản âm cũ trả JSON dương và loại deduction ở cả hai API', [legacyTypedLedger, legacyTypedPublic].every((r) => {
    const e = r.json?.entries?.find((entry) => entry.id === legacyId);
    return e?.amount === 5000 && e?.unitAmount === 5000 && e?.entryKind === 'deduction' && r.json?.totals?.unsettled === 55000;
  }), legacyTypedPublic.json);
  const normalizedLegacy = await api('PATCH', `/api/entries/${legacyId}`, { note: 'Đã cập nhật' });
  const legacyStored = await fixtureClient.db('so_no_test').collection('entries').findOne({ _id: legacyEntry.insertedId });
  check('sửa ghi chú khoản cũ chuẩn hoá lưu dương mà vẫn trừ đúng', normalizedLegacy.json?.entry?.entryKind === 'deduction' && legacyStored?.amount === 5000 && legacyStored?.entryKind === 'deduction' && (await api('GET', typedPath)).json?.totals?.unsettled === 55000, legacyStored);

  const typedPartial = await api('POST', `${typedPath}/settle`, { periodEnd: today, amount: 20000 });
  const afterTypedPartial = await api('GET', typedPath);
  check('chốt một phần sau khi trừ: kỳ 55000 nhận 20000 còn nợ 35000', typedPartial.status === 201 && typedPartial.json?.settlement?.periodAmount === 55000 && typedPartial.json?.settlement?.carriedAmount === 35000 && afterTypedPartial.json?.totals?.unsettled === 35000, typedPartial.json);
  check('khoản chuyển dư luôn là nợ dương và chỉ đọc', afterTypedPartial.json?.entries?.some((e) => e.carryOfSettlementId === typedPartial.json?.settlement?.id && e.entryKind === 'debt' && e.amount === 35000 && e.editable === false), afterTypedPartial.json?.entries);
  await api('POST', `/api/settlements/${typedPartial.json.settlement.id}`, { reason: 'Kiểm tra hoàn lại khoản trừ' });
  check('huỷ chốt khôi phục nợ trừ đúng và bỏ khoản chuyển dư', (await api('GET', typedPath)).json?.totals?.unsettled === 55000);
  await api('DELETE', `/api/entries/${typedDeductionId}`);
  check('xoá khoản trừ làm số nợ tăng đúng, giữ khoản trừ cũ còn lại', (await api('GET', typedPath)).json?.totals?.unsettled === 95000);

  const credit = await api('POST', '/api/debtors', { name: 'Khoản trừ vượt nợ' });
  const creditPath = `/api/debtors/${credit.json.debtor.id}`;
  await api('POST', `${creditPath}/entries`, { date: today, amount: 25000, category: 'Đặt cơm giúp', entryKind: 'deduction' });
  const creditSettle = await api('POST', `${creditPath}/settle`, { periodEnd: today });
  check('khoản trừ vượt nợ giữ số dư âm, không cho chốt xóa số dư', creditSettle.status === 400 && (await api('GET', creditPath)).json?.totals?.unsettled === -25000, creditSettle.json);

  console.log('\n=== Tương thích khoản trừ từ client cũ ===');
  const oldClient = await api('POST', '/api/debtors', { name: 'Client cũ chưa có loại khoản' });
  const oldId = oldClient.json.debtor.id;
  const oldPath = `/api/debtors/${oldId}`;
  const screenshotPayload = await api('POST', `${oldPath}/entries`, { date: today, items: [
    { category: 'Đặt đồ ăn', unitAmount: -34000, quantity: 1, note: '' },
  ] });
  const oldEntryId = screenshotPayload.json?.entry?.id;
  check('payload client cũ unitAmount -34000, quantity 1 không có loại được chấp nhận',
    screenshotPayload.status === 201 && screenshotPayload.json?.entry?.entryKind === 'deduction' && screenshotPayload.json?.entry?.amount === 34000 && screenshotPayload.json?.entry?.unitAmount === 34000 && screenshotPayload.json?.createdTotal === -34000, screenshotPayload.json);
  const oldStored = await fixtureClient.db('so_no_test').collection('entries').findOne({ _id: new ObjectId(oldEntryId) });
  check('client cũ vẫn lưu số dương và loại tường minh trong DB', oldStored?.entryKind === 'deduction' && oldStored?.amount === 34000 && oldStored?.unitAmount === 34000, oldStored);
  const oldSingle = await api('POST', `${oldPath}/entries`, { date: today, category: 'Giảm nợ client rất cũ', amount: '-5.000' });
  check('thêm đơn khoản legacy amount chuỗi âm có dấu phân cách', oldSingle.status === 201 && oldSingle.json?.entry?.entryKind === 'deduction' && oldSingle.json?.entry?.amount === 5000, oldSingle.json);
  const oldRange = await api('POST', `${oldPath}/entries`, { fromDate: yesterday, toDate: today, items: [
    { category: 'Nợ client cũ', unitAmount: 50000, quantity: 2 },
    { category: 'Trừ client cũ', unitAmount: -10000, quantity: 2 },
    { category: 'Trừ client mới', unitAmount: 10000, quantity: 1, entryKind: 'deduction' },
  ] });
  check('khoảng ngày trộn nợ/trừ legacy và trừ có loại tính đúng 70000', oldRange.status === 201 && oldRange.json?.createdTotal === 70000 && oldRange.json?.entries?.every((e) => e.entryType === 'range' && e.amount > 0), oldRange.json);
  const oldPublic = await api('GET', `/api/public/${oldClient.json.debtor.accessCode}`, undefined, { cookie: '' });
  check('admin/public tính tổng legacy -34000 -5000 +70000 = 31000',
    (await api('GET', oldPath)).json?.totals?.unsettled === 31000 && oldPublic.json?.totals?.unsettled === 31000 && oldPublic.json?.entries?.every((e) => e.amount > 0 && ['debt', 'deduction'].includes(e.entryKind)), oldPublic.json?.totals);

  const oldDebtId = oldRange.json.entries[0].id;
  const oldPatch = await api('PATCH', `/api/entries/${oldDebtId}`, { unitAmount: -12000, quantity: 2 });
  check('PATCH legacy âm không có loại đổi nợ thành khoản trừ dương', oldPatch.status === 200 && oldPatch.json?.entry?.entryKind === 'deduction' && oldPatch.json?.entry?.unitAmount === 12000 && oldPatch.json?.entry?.amount === 24000, oldPatch.json);
  const oldPositivePatch = await api('PATCH', `/api/entries/${oldDebtId}`, { unitAmount: 13000 });
  check('PATCH dương thiếu loại giữ khoản trừ hiện tại', oldPositivePatch.status === 200 && oldPositivePatch.json?.entry?.entryKind === 'deduction' && oldPositivePatch.json?.entry?.amount === 26000, oldPositivePatch.json);
  const oldNotePatch = await api('PATCH', `/api/entries/${oldDebtId}`, { note: 'Đổi ghi chú' });
  const oldQuantityPatch = await api('PATCH', `/api/entries/${oldDebtId}`, { quantity: 3 });
  check('PATCH ghi chú hoặc số lượng giữ chiều khoản trừ', oldNotePatch.json?.entry?.entryKind === 'deduction' && oldNotePatch.json?.entry?.amount === 26000 && oldQuantityPatch.json?.entry?.entryKind === 'deduction' && oldQuantityPatch.json?.entry?.amount === 39000, oldQuantityPatch.json);
  const oldAmountPatch = await api('PATCH', `/api/entries/${oldDebtId}`, { amount: '-14.000' });
  check('PATCH legacy amount âm chuẩn hoá dương, số lượng 1', oldAmountPatch.status === 200 && oldAmountPatch.json?.entry?.entryKind === 'deduction' && oldAmountPatch.json?.entry?.amount === 14000 && oldAmountPatch.json?.entry?.quantity === 1, oldAmountPatch.json);

  const invalidOldZero = await api('POST', `${oldPath}/entries`, { date: today, category: '0 legacy', unitAmount: 0 });
  const invalidOldFraction = await api('POST', `${oldPath}/entries`, { date: today, category: 'Lẻ legacy', unitAmount: -34000.5 });
  const invalidOldMax = await api('POST', `${oldPath}/entries`, { date: today, category: 'Vượt trần legacy', unitAmount: -1000000000001 });
  const invalidOldProduct = await api('POST', `${oldPath}/entries`, { date: today, category: 'Tổng vượt trần legacy', unitAmount: -1000000000000, quantity: 2 });
  const explicitNegativeDebt = await api('PATCH', `/api/entries/${oldEntryId}`, { unitAmount: -34000, entryKind: 'debt' });
  const explicitNegativeDeduction = await api('PATCH', `/api/entries/${oldEntryId}`, { unitAmount: -34000, entryKind: 'deduction' });
  check('tương thích legacy vẫn chặn 0, số lẻ, vượt trần và tiền âm khi có loại', [invalidOldZero, invalidOldFraction, invalidOldMax, invalidOldProduct, explicitNegativeDebt, explicitNegativeDeduction].every((r) => r.status === 400), [invalidOldZero.json, invalidOldFraction.json, invalidOldMax.json, invalidOldProduct.json, explicitNegativeDebt.json, explicitNegativeDeduction.json]);

  console.log('\n=== Quên mật khẩu (cần recovery key) ===');
  const noKey = await api('POST', '/api/auth/password', { newPassword: NEW_PASSWORD });
  check('thiếu khoá khôi phục → 400', noKey.status === 400, noKey.json);

  const wrongKey = await api('POST', '/api/auth/password', { recoveryKey: 'sai-khoa', newPassword: NEW_PASSWORD });
  check('sai khoá khôi phục → 401', wrongKey.status === 401, wrongKey.json);

  const shortPassword = await api('POST', '/api/auth/password', { recoveryKey: RECOVERY_KEY, newPassword: '123' });
  check('mật khẩu mới quá ngắn → 400', shortPassword.status === 400, shortPassword.json);

  const changed = await api('POST', '/api/auth/password', { recoveryKey: RECOVERY_KEY, newPassword: NEW_PASSWORD });
  check('đúng khoá + mật khẩu mới → 200', changed.status === 200, changed.json);

  const oldPassword = await api('POST', '/api/auth/login', { password: PASSWORD });
  check('mật khẩu cũ không còn dùng được → 401', oldPassword.status === 401, oldPassword.json);

  const newPasswordLogin = await api('POST', '/api/auth/login', { password: NEW_PASSWORD });
  check('đăng nhập bằng mật khẩu mới → 200', newPasswordLogin.status === 200, newPasswordLogin.json);
  const newCookie = (newPasswordLogin.setCookie[0] ?? '').split(';')[0];
  if (newCookie) cookie = newCookie;

  const stillWorks = await api('GET', '/api/debtors');
  check('session mới dùng được', stillWorks.status === 200, stillWorks.json);

  console.log('\n=== Đăng xuất ===');
  const logout = await api('POST', '/api/auth/logout', {});
  check('đăng xuất xoá cookie', /Max-Age=0/.test(logout.setCookie[0] ?? ''), logout.setCookie);

  console.log('\n=== Lưu trữ ===');
  const archived = await api('PATCH', `/api/debtors/${debtor.id}`, { archived: true });
  check('lưu trữ → 200', archived.status === 200, archived.json);
  const pubArchived = await api('GET', `/api/public/${debtor.accessCode}`, undefined, { cookie: '' });
  check('link của con nợ đã lưu trữ → 404', pubArchived.status === 404, pubArchived.json);
} catch (error) {
  failures += 1;
  console.error('LỖI TEST:', error);
  console.error(logs.join(''));
} finally {
  server.kill();
  await fixtureClient.close();
  await mongo.stop();
}

console.log(`\n${failures === 0 ? '✅ Tất cả kiểm thử API đều đạt' : `❌ ${failures} kiểm thử thất bại`}`);
process.exit(failures === 0 ? 0 : 1);
