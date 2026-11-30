import dotenv from 'dotenv';
import { bootstrapInitialOwner, hasOwnerAccount, initDatabase } from './db.ts';

dotenv.config();

function run() {
  const email = process.env.INITIAL_OWNER_EMAIL?.trim() || '';
  const password = process.env.INITIAL_OWNER_PASSWORD || '';
  const secondaryPin = (process.env.INITIAL_OWNER_SECONDARY_PIN ?? process.env.INITIAL_OWNER_MFA_PIN)?.trim() || '';
  const fullName = process.env.INITIAL_OWNER_NAME?.trim() || 'System Owner';
  const phone = process.env.INITIAL_OWNER_PHONE?.trim() || undefined;

  if (!email || !password || !secondaryPin) {
    console.error(
      'Missing required environment variables: INITIAL_OWNER_EMAIL, INITIAL_OWNER_PASSWORD, and INITIAL_OWNER_SECONDARY_PIN must all be set.',
    );
    process.exit(1);
  }

  const db = initDatabase();
  try {
    if (hasOwnerAccount(db)) {
      console.error('Refused: an Owner account already exists. One-time bootstrap cannot re-create an Owner.');
      process.exit(1);
    }
    const created = bootstrapInitialOwner(db, {
      email,
      fullName,
      phone,
      password,
      mfaPin: secondaryPin,
    });
    console.log(`Initial Owner account created successfully (userId=${created.userId}).`);
  } catch (err) {
    console.error(`Owner bootstrap failed: ${(err as Error).message}`);
    process.exit(1);
  } finally {
    db.close();
  }
}

run();
