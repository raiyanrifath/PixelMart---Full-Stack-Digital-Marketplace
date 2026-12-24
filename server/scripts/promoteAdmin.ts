import { connectMongo } from '../db/mongo.ts';

async function main() {
  const emailArg = process.argv[2]?.trim().toLowerCase();
  if (!emailArg) {
    console.error('Usage: npm run promote-admin -- user@example.com');
    process.exit(1);
  }

  const { client, db } = await connectMongo();
  try {
    const result = await db.collection('users').findOneAndUpdate(
      { email: emailArg },
      { $set: { role: 'admin', isBlocked: false, updatedAt: new Date() } },
      { returnDocument: 'after' }
    );

    if (!result) {
      console.error(`No user found with email: ${emailArg}. Register the account first, then rerun this command.`);
      process.exit(1);
    }

    console.log(`Successfully promoted ${result.email} (${result.name}) to Admin role.`);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('Failed to promote admin:', err.message);
  process.exit(1);
});
