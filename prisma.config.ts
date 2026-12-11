import "dotenv/config";
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: {
    // Every push names its database; the default only lets `prisma generate`
    // run where no DATABASE_URL is set, as in a fresh npm install's postinstall.
    url: process.env["DATABASE_URL"] ?? "file:./prisma/master.db",
  },
});
