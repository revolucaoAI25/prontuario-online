import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, connect, one, createStaff, asUser, createPatient, agendaId, expectDbError } from '../helpers/db.js';

// Dr. Everson sees every agenda's takings; the reception sees Estética and
// Depilação (commissions) and the expenses; nobody else sees the doctors'.
let db;
let admin;
let secretaria;
let simone;
let patient;
const agenda = {};

before(async () => {
  resetDatabase();
  db = await connect();
  admin = await createStaff(db, { name: 'Everson', role: 'admin', agendaName: 'Dr. Everson Rezeck' });
  secretaria = await createStaff(db, { name: 'Ana', role: 'secretaria' });
  simone = await createStaff(db, { name: 'Simone', role: 'profissional', agendaName: 'Simone Rezeck' });
  patient = await createPatient(db, { name: 'Pagante' });
  for (const [key, name] of [['everson', 'Dr. Everson Rezeck'], ['simone', 'Simone Rezeck'], ['estetica', 'Estética'], ['depilacao', 'Depilação a laser']]) {
    agenda[key] = await agendaId(db, name);
  }
});
after(() => db.end());

// A visit that happened yesterday, paid at the front desk.
async function paidVisit(agendaKey, amount, method = 'pix') {
  const appt = await one(
    db,
    `insert into appointments (agenda_id, patient_id, starts_at, ends_at, status)
     values ($1, $2, local_timestamp(clinic_today() - 1, '10:00'), local_timestamp(clinic_today() - 1, '10:40'), 'chegou') returning id`,
    [agenda[agendaKey], patient],
  );
  await asUser(db, secretaria, () =>
    db.query(
      `insert into payments (patient_id, appointment_id, amount, method, status, occurred_on) values ($1, $2, $3, $4, 'pago', clinic_today() - 1)`,
      [patient, appt.id, amount, method],
    ),
  );
}

const summary = (user) => asUser(db, user, async () => (await one(db, `select finance_summary(clinic_today() - 1, clinic_today() - 1) as s`)).s);
const visibleAmounts = (user) =>
  asUser(db, user, async () => (await db.query(`select amount::int from payments order by amount`)).rows.map((r) => r.amount));

test('every agenda except Dr. Everson’s is shared with the reception by default', async () => {
  const { rows } = await db.query(`select name from agendas where finance_shared order by name`);
  assert.deepEqual(rows.map((r) => r.name), ['Depilação a laser', 'Estética', 'Simone Rezeck']);
});

test('a payment for a visit takes the visit agenda', async () => {
  await paidVisit('everson', 1500, 'cartao_credito');
  await paidVisit('simone', 800);
  await paidVisit('estetica', 260);
  await paidVisit('depilacao', 300, 'dinheiro');
  const { rows } = await db.query(`select a.name, p.amount::int from payments p join agendas a on a.id = p.agenda_id order by p.amount`);
  assert.deepEqual(rows.map((r) => `${r.name}:${r.amount}`), ['Estética:260', 'Depilação a laser:300', 'Simone Rezeck:800', 'Dr. Everson Rezeck:1500']);
});

test('the reception records any payment but reads only the shared agendas', async () => {
  assert.deepEqual(await visibleAmounts(admin), [260, 300, 800, 1500]);
  assert.deepEqual(await visibleAmounts(secretaria), [260, 300, 800]);
  assert.deepEqual(await visibleAmounts(simone), [260, 300, 800], 'professionals do not see Dr. Everson either');

  const hidden = (await one(db, `select id from payments where amount = 1500`)).id;
  const changed = await asUser(db, secretaria, async () => (await db.query(`update payments set amount = 1 where id = $1`, [hidden])).rowCount);
  assert.equal(changed, 0, 'a hidden payment cannot be changed either');
});

test('the daily close: per agenda for the admin, shared agendas only for the reception', async () => {
  const mine = await summary(admin);
  assert.equal(Number(mine.total_pago), 2860);
  const everson = mine.por_agenda.find((a) => a.nome === 'Dr. Everson Rezeck');
  assert.equal(Number(everson.pago), 1500);
  assert.equal(everson.atendimentos, 1);
  assert.equal(everson.por_forma[0].forma, 'cartao_credito');
  assert.deepEqual(mine.por_agenda.map((a) => a.nome), ['Dr. Everson Rezeck', 'Simone Rezeck', 'Estética', 'Depilação a laser', 'Produtos']);

  const reception = await summary(secretaria);
  assert.equal(Number(reception.total_pago), 1360);
  assert.deepEqual(reception.por_agenda.map((a) => a.nome), ['Simone Rezeck', 'Estética', 'Depilação a laser', 'Produtos']);
  assert.ok(!JSON.stringify(reception).includes('1500'), 'the hidden total does not leave the database');

  await expectDbError(asUser(db, simone, () => db.query(`select finance_summary(clinic_today(), clinic_today())`)), 'acesso_negado');
});

test('turning sharing off and on in Ajustes changes what the reception sees', async () => {
  await asUser(db, admin, () => db.query(`update agendas set finance_shared = false where id = $1`, [agenda.simone]));
  assert.deepEqual(await visibleAmounts(secretaria), [260, 300]);
  await asUser(db, admin, () => db.query(`update agendas set finance_shared = true where id = $1`, [agenda.simone]));
  const flipped = await asUser(db, secretaria, async () => (await db.query(`update agendas set finance_shared = true where id = $1`, [agenda.everson])).rowCount);
  assert.equal(flipped, 0, 'only the admin changes what the reception sees');
  assert.deepEqual(await visibleAmounts(secretaria), [260, 300, 800]);
});

test('an archived agenda shows up in the report only when it has money in the period', async () => {
  const old = await one(db, `insert into agendas (name, active, sort_order) values ('Consultório antigo', false, 9) returning id`);
  const names = async () => (await summary(admin)).por_agenda.map((a) => a.nome);
  assert.ok(!(await names()).includes('Consultório antigo'));
  await db.query(`insert into payments (patient_id, agenda_id, amount, method, status, occurred_on) values ($1, $2, 70, 'pix', 'pago', clinic_today() - 1)`, [patient, old.id]);
  assert.ok((await names()).includes('Consultório antigo'));
  await db.query(`delete from payments where agenda_id = $1`, [old.id]);
});

test('product sales: their own "Produtos" card, always there; with or without a patient', async () => {
  const day = (await one(db, `select (clinic_today() - 3)::text as d`)).d;
  const empty = await asUser(db, secretaria, async () => (await one(db, `select finance_summary($1, $1) as s`, [day])).s);
  const products = empty.por_agenda.at(-1);
  assert.deepEqual([products.agenda_id, products.nome, Number(products.pago)], [null, 'Produtos', 0], 'shown even with no sale');

  await asUser(db, secretaria, () => db.query(
    `insert into payments (patient_id, amount, method, status, occurred_on, description) values ($1, 45, 'pix', 'pago', $2, 'Sabonete')`, [patient, day]));
  // someone who only came to buy: no patient
  await asUser(db, secretaria, () => db.query(
    `insert into payments (patient_id, amount, method, status, occurred_on, description) values (null, 120, 'dinheiro', 'pago', $1, '2x Protetor solar')`, [day]));
  const s = await asUser(db, secretaria, async () => (await one(db, `select finance_summary($1, $1) as s`, [day])).s);
  assert.equal(Number(s.por_agenda.at(-1).pago), 165);
  assert.equal(Number(s.por_agenda.at(-1).quantidade), 2);

  // a payment of an agenda still needs its patient
  await expectDbError(
    asUser(db, secretaria, () => db.query(`insert into payments (patient_id, agenda_id, amount, method, status) values (null, $1, 50, 'pix', 'pago')`, [agenda.simone])),
    'payments_patient_unless_product',
  );
  await db.query(`delete from payments where occurred_on = $1`, [day]);
});

test('the reception deletes the entries it made itself (a duplicate); the admin any; every deletion is kept', async () => {
  const day = (await one(db, `select (clinic_today() - 5)::text as d`)).d;
  const add = (user, agendaKey, amount) => asUser(db, user, () => one(db,
    `insert into payments (patient_id, agenda_id, amount, method, status, occurred_on) values ($1, $2, $3, 'pix', 'pago', $4) returning id`,
    [patient, agenda[agendaKey], amount, day]));
  const del = (user, id) => asUser(db, user, async () => (await db.query(`delete from payments where id = $1`, [id])).rowCount);

  const mine = await add(secretaria, 'estetica', 111);
  const duplicate = await add(secretaria, 'estetica', 111);
  const byAdmin = await add(admin, 'estetica', 222);
  assert.equal(await del(secretaria, duplicate.id), 1, 'her own duplicate');
  assert.equal(await del(secretaria, byAdmin.id), 0, 'not someone else’s');
  assert.equal(await del(simone, mine.id), 0, 'professionals do not delete');
  assert.equal(await del(admin, byAdmin.id), 1);

  const kept = await asUser(db, admin, async () => (await db.query(
    `select payment->>'amount' as amount, deleted_by from payment_deletions where payment_id = any($1) order by id`, [[duplicate.id, byAdmin.id]])).rows);
  assert.deepEqual(kept.map((k) => [Number(k.amount), k.deleted_by]), [[111, secretaria], [222, admin]]);
  assert.equal((await asUser(db, secretaria, () => db.query(`select * from payment_deletions`))).rows.length, 0, 'the log is for the admin');
  await db.query(`delete from payments where occurred_on = $1`, [day]);
});

test('expenses: the reception records and edits them, only the admin deletes, professionals do not see them', async () => {
  const expense = await asUser(db, secretaria, () =>
    one(db, `insert into expenses (occurred_on, description, category, amount, method) values (clinic_today() - 1, 'Cesta básica', 'Compras', 300, 'dinheiro') returning id, created_by`),
  );
  assert.equal(expense.created_by, secretaria);
  await asUser(db, secretaria, () => db.query(`insert into expenses (occurred_on, description, category, amount) values (clinic_today() - 1, 'Conta de luz', 'Contas', 150)`));
  await asUser(db, secretaria, () => db.query(`update expenses set amount = 310 where id = $1`, [expense.id]));

  const reception = await summary(secretaria);
  assert.equal(Number(reception.despesas_total), 460);
  assert.deepEqual(reception.despesas_por_categoria.map((c) => c.categoria), ['Compras', 'Contas']);
  assert.equal(Number((await summary(admin)).despesas_total), 460);

  assert.equal((await asUser(db, simone, () => db.query(`select * from expenses`))).rows.length, 0);
  await expectDbError(asUser(db, simone, () => db.query(`insert into expenses (description, amount) values ('x', 1)`)), 'row-level security');
  const deletedBySecretary = await asUser(db, secretaria, async () => (await db.query(`delete from expenses where id = $1`, [expense.id])).rowCount);
  assert.equal(deletedBySecretary, 0);
  const deletedByAdmin = await asUser(db, admin, async () => (await db.query(`delete from expenses where id = $1`, [expense.id])).rowCount);
  assert.equal(deletedByAdmin, 1);
});
