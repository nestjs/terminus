import { execSync } from 'node:child_process';

export default function setup() {
  execSync('npx prisma generate --schema e2e/prisma/schema-mysql.prisma', {
    stdio: 'inherit',
  });
}
