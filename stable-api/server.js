const fastify = require('fastify')({ logger: true });
const { Pool } = require('pg');
require('dotenv').config();

// Postgres connection pool
const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/stable_mvp',
});

// Helper: Run queries safely
const db = async (text, params) => {
  const start = Date.now();
  const res = await pool.query(text, params);
  const duration = Date.now() - start;
  fastify.log.info({ query: text, params, duration, rows: res.rowCount });
  return res;
};

// 1. Fetch Bucket Balances
fastify.get('/api/buckets/:userId', async (request, reply) => {
  const { userId } = request.params;
  
  const res = await db('SELECT * FROM bucket_balances WHERE user_id = $1', [userId]);
  if (res.rows.length === 0) {
    return reply.status(404).send({ error: 'User buckets not found' });
  }

  // Also calculate stable runway (months of coverage)
  const salaryRes = await db('SELECT target_salary FROM salary_mode_config WHERE user_id = $1', [userId]);
  let runwayMonths = 0;
  
  if (salaryRes.rows.length > 0 && salaryRes.rows[0].target_salary > 0) {
    runwayMonths = res.rows[0].stability_balance / salaryRes.rows[0].target_salary;
  }

  return {
    balances: res.rows[0],
    runway_months: runwayMonths
  };
});

// 2. Add Income API (Allocation Logic)
// Basic splits: 50% Spendable, 30% Stability, 15% Emergency, 5% Tax
fastify.post('/api/income', async (request, reply) => {
  const { userId, amount, source = 'manual' } = request.body;

  if (!userId || amount <= 0) {
    return reply.status(400).send({ error: 'Invalid userId or amount' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN'); // Start Transaction

    // Math (using integers / paise for real apps, here we assume direct integers)
    const spendable = Math.floor(amount * 0.50);
    const stability = Math.floor(amount * 0.30);
    const emergency = Math.floor(amount * 0.15);
    const tax = amount - spendable - stability - emergency; // Remainder to tax

    // 1. Create Income Event
    const incomeRes = await client.query(
      'INSERT INTO income_events (user_id, amount, source) VALUES ($1, $2, $3) RETURNING id',
      [userId, amount, source]
    );
    const incomeId = incomeRes.rows[0].id;

    // 2. Log Allocation
    await client.query(
      `INSERT INTO allocations 
       (income_event_id, user_id, spendable_cut, stability_cut, emergency_cut, tax_cut) 
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [incomeId, userId, spendable, stability, emergency, tax]
    );

    // 3. Update Bucket Balances
    await client.query(
      `UPDATE bucket_balances 
       SET spendable_balance = spendable_balance + $1,
           stability_balance = stability_balance + $2,
           emergency_balance = emergency_balance + $3,
           tax_balance = tax_balance + $4,
           last_updated = CURRENT_TIMESTAMP
       WHERE user_id = $5`,
      [spendable, stability, emergency, tax, userId]
    );

    await client.query('COMMIT');
    
    return {
      success: true,
      incomeId,
      allocated: { spendable, stability, emergency, tax }
    };
  } catch (err) {
    await client.query('ROLLBACK');
    fastify.log.error(err);
    reply.status(500).send({ error: 'Failed to process income allocation' });
  } finally {
    client.release();
  }
});

// 3. Set Salary Mode Configuration
fastify.post('/api/salary/config', async (request, reply) => {
  const { userId, targetSalary, payoutDay } = request.body;

  if (targetSalary <= 0 || payoutDay < 1 || payoutDay > 28) {
    return reply.status(400).send({ error: 'Invalid salary target or payout day (must be 1-28)' });
  }

  try {
    await db(
      `INSERT INTO salary_mode_config (user_id, target_salary, payout_day) 
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id) 
       DO UPDATE SET target_salary = $2, payout_day = $3`,
      [userId, targetSalary, payoutDay]
    );

    return { success: true, message: 'Salary mode updated' };
  } catch (err) {
    fastify.log.error(err);
    reply.status(500).send({ error: 'Failed to update salary config' });
  }
});

// 4. Force salary payout logic (simulates the cron job)
fastify.post('/api/salary/execute', async (request, reply) => {
  const { userId } = request.body;

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Get salary config
    const configRes = await client.query('SELECT * FROM salary_mode_config WHERE user_id = $1 AND status = $2', [userId, 'ACTIVE']);
    if (configRes.rows.length === 0) {
      throw new Error('No active salary configuration found');
    }
    const target = configRes.rows[0].target_salary;

    // Get stability balance
    const bucketsRes = await client.query('SELECT stability_balance FROM bucket_balances WHERE user_id = $1 FOR UPDATE', [userId]);
    const currentBalance = bucketsRes.rows[0].stability_balance;

    if (currentBalance < target) {
      // In a real app: Execute partial payout or issue warning
      throw new Error('Insufficient stability balance for full payout');
    }

    // Deduct from stability pool
    await client.query(
      'UPDATE bucket_balances SET stability_balance = stability_balance - $1 WHERE user_id = $2',
      [target, userId]
    );

    // Log payout
    await client.query(
      'INSERT INTO payout_jobs (user_id, amount, status) VALUES ($1, $2, $3)',
      [userId, target, 'COMPLETED']
    );

    // [BaaS Integration happens here in prod: IMPS/NEFT call to RazorpayX]

    await client.query('COMMIT');
    return { success: true, payoutStatus: 'COMPLETED', amount: target };
  } catch (err) {
    await client.query('ROLLBACK');
    fastify.log.error(err);
    reply.status(400).send({ error: err.message });
  } finally {
    client.release();
  }
});

// Start Server
const start = async () => {
  try {
    await fastify.listen({ port: 3001, host: '0.0.0.0' });
    fastify.log.info("GigS API is running on http://localhost:3001");
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

start();
