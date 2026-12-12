import { expect, it } from "vitest";
import { runMigrations } from "../src/db/migrate.js";
import { createTestDb } from "./helpers/db.js";

it("0053 给 routines 补上 timezone 列，旧行默认为 Asia/Shanghai 且不允许为 NULL", async () => {
  const database = await createTestDb({ through: "0052_bright_hercules.sql" });
  try {
    const { sql } = database;
    await sql`INSERT INTO users (id, name, email, password_hash) VALUES ('u1', '甲', 'a@baize.dev', 'x')`;
    await sql`
      INSERT INTO bots (id, owner_id, name, hue, shape)
      VALUES ('b1', 'u1', '小服', 'coral', 'cloud')
    `;
    await sql`
      INSERT INTO routines (id, bot_id, name, instruction)
      VALUES ('r1', 'b1', '早报', '读工单')
    `;

    expect(await runMigrations(sql)).toContain("0053_routine_timezone.sql");
    expect(await sql`SELECT id, timezone FROM routines WHERE id = 'r1'`).toEqual([
      { id: "r1", timezone: "Asia/Shanghai" },
    ]);

    await sql`
      INSERT INTO routines (id, bot_id, name, instruction, timezone)
      VALUES ('r2', 'b1', '美东早报', '读工单', 'America/New_York')
    `;
    expect(await sql`SELECT id, timezone FROM routines WHERE id = 'r2'`).toEqual([
      { id: "r2", timezone: "America/New_York" },
    ]);

    await expect(
      sql`
        INSERT INTO routines (id, bot_id, name, instruction, timezone)
        VALUES ('r-null', 'b1', '空时区', '读工单', NULL)
      `,
      "timezone 不允许为 NULL",
    ).rejects.toThrow();
  } finally {
    await database.close();
  }
});
