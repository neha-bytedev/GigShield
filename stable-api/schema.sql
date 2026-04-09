-- Database: stable_mvp (PostgreSQL)

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_number VARCHAR(15) UNIQUE NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Income events logged from AA / manually
CREATE TABLE IF NOT EXISTS income_events (
  id SERIAL PRIMARY KEY,
  user_id UUID REFERENCES users(id),
  amount INT NOT NULL, -- Stored in smallest currency unit (e.g. paise)
  source VARCHAR(255) DEFAULT 'manual',
  status VARCHAR(20) DEFAULT 'CONFIRMED',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Balances table
CREATE TABLE IF NOT EXISTS bucket_balances (
  user_id UUID PRIMARY KEY REFERENCES users(id),
  spendable_balance INT DEFAULT 0,
  stability_balance INT DEFAULT 0,
  emergency_balance INT DEFAULT 0,
  tax_balance INT DEFAULT 0,
  last_updated TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Immutable ledger for all allocations
CREATE TABLE IF NOT EXISTS allocations (
  id SERIAL PRIMARY KEY,
  income_event_id INT REFERENCES income_events(id),
  user_id UUID REFERENCES users(id),
  spendable_cut INT NOT NULL,
  stability_cut INT NOT NULL,
  emergency_cut INT NOT NULL,
  tax_cut INT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Salary config table
CREATE TABLE IF NOT EXISTS salary_mode_config (
  user_id UUID PRIMARY KEY REFERENCES users(id),
  target_salary INT NOT NULL,
  payout_day INT NOT NULL CHECK (payout_day >= 1 AND payout_day <= 28),
  status VARCHAR(20) DEFAULT 'ACTIVE'
);

-- Payout logs
CREATE TABLE IF NOT EXISTS payout_jobs (
  id SERIAL PRIMARY KEY,
  user_id UUID REFERENCES users(id),
  amount INT NOT NULL,
  status VARCHAR(20) DEFAULT 'COMPLETED',
  executed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Basic trigger to initialize buckets for a new user
CREATE OR REPLACE FUNCTION initialize_buckets()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO bucket_balances (user_id) VALUES (NEW.id);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER create_user_buckets
AFTER INSERT ON users
FOR EACH ROW
EXECUTE FUNCTION initialize_buckets();
