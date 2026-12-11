import { DatabaseSync, type StatementSync } from 'node:sqlite';

export class SourceCoverage {
  private readonly db = new DatabaseSync('');
  private readonly insert: StatementSync;
  constructor(
    private readonly start: number,
    private readonly end: number,
  ) {
    this.db.exec(`PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA temp_store=FILE;
      CREATE TABLE intervals (start INTEGER NOT NULL, end INTEGER NOT NULL); BEGIN;`);
    this.insert = this.db.prepare('INSERT INTO intervals VALUES (?, ?)');
  }
  add(start: number, end: number): void {
    this.insert.run(start, end);
  }
  finish(): { gaps: Array<{ startLine: number; endLine: number }>; totalGaps: number } {
    const gaps: Array<{ startLine: number; endLine: number }> = [];
    let next = this.start,
      totalGaps = 0;
    for (const row of this.db.prepare('SELECT start, end FROM intervals ORDER BY start, end').iterate()) {
      if (Number(row.start) > next) {
        totalGaps++;
        if (gaps.length < 512) gaps.push({ startLine: next, endLine: Number(row.start) - 1 });
      }
      next = Math.max(next, Number(row.end) + 1);
    }
    if (next <= this.end) {
      totalGaps++;
      if (gaps.length < 512) gaps.push({ startLine: next, endLine: this.end });
    }
    return { gaps, totalGaps };
  }
  close(): void {
    this.db.close();
  }
}
