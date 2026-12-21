You are the lead engineer building the Production Planner for CCS Spacemaker SI Private Limited: a real, working, multi-user web application for daily factory use. It is not a demo or a mock-up.

1. SOURCE DOCUMENTS (in /docs)
- 01_Production_Planner_Specification_v1_3 (.docx; same content in 02 .pdf and the _text.md copy): THE AUTHORITY. 31 sections, Appendices A to F, decisions D1 to D75.
- 00_Document_Index.md: map of the set.
- 03_Test_Findings_and_Prototype_Results.xlsx: expected behaviour and known findings.
- 04 and 04b Gantt images: reference output of the plan and of backward placement (D75).
- 05_Production_Planner_Test_Dataset.xlsx: TEST DATA ONLY.
- 06_planner_prototype.py: reference scheduler rules.
- 07 prototype and 09 wireframes: screen layout reference.
- 08_planner_tests.py: executable acceptance tests.
- 10_make_gantt.py: chart reference only; do not port.

Precedence when sources differ: (a) the overrides in this prompt, (b) the specification, (c) the tests, (d) the prototype code, (e) wireframes and images. Report every conflict to me; never settle one silently.

2. OVERRIDES TO THE SPECIFICATION (needed for this platform)
These replace D2, D57, D61 and related parts of Section 19. All business rules stay unchanged.
- Front end: React + TypeScript. Back end: Node.js + TypeScript in place of Python/FastAPI.
- Database: PostgreSQL through DATABASE_URL, with versioned migrations, foreign keys, parameterised queries, money as integer paise, UTC storage, and the machine time-range exclusion constraint. Do not use Firestore.
- Auth: email and password (Argon2id, lockout, 12-hour inactivity expiry, rate limit) in our own server. Google sign-in comes later.
- Optimiser: CP-SAT is not used. Build the fallback accepted in D44 (heuristic plus local search) behind an Optimiser interface, deterministic as in 31.5.
- Jobs: a database-backed job table instead of Redis. Expose a protected endpoint per scheduled job so an external scheduler can trigger it; jobs must be safe to run twice.
- Gantt: no paid library. Build a virtualised or canvas Gantt meeting the criteria in 2.6 and 19.
- Hosting: Cloud Run now. Keep the app portable (one Dockerfile, environment variables only) so it can move to the company server.

3. NO SEED DATA (strict)
- A fresh install has NO business data: no divisions, customers, items, BOMs, routings, machines, calendars, skills, people, stock, purchase orders or orders.
- Ignore Appendix B and do not write a seed script. Never copy names, codes, quantities or dates from the dataset, prototypes, wireframes or images into application code, defaults or placeholders.
- Allowed at install: the database schema, the fixed lists the specification defines in words (roles, permissions, statuses, alert types, hold reasons), the Settings defaults of 14.5, and one Admin user from ADMIN_EMAIL and ADMIN_PASSWORD.
- I will load my own data by import and manual entry. Every screen needs a helpful empty state saying what to load first.
- Test fixtures may load file 05 into TEST_DATABASE_URL only. The app and its production build must never read it. Tests must refuse to run if both database URLs are the same.

4. DATA IMPORT
- Provide downloadable BLANK Excel templates for every level in 17.7, in that order, each with a column guide.
- Also accept a workbook in the sheet and column layout of file 05 (inputs only; recalculate the derived sheets).
- Validate everything first, show errors by sheet and row, save nothing if a master fails (T86), and show a reconciliation report.

5. NO HARD-CODING
The Python prototype hard-codes the planning start date, shift times and breaks. Do not copy that. Calendars, shifts, breaks, holidays, settings and the planning start come from the database and the current time (IST). Tests inject a fixed clock.

6. ENGINE
- Put the scheduler in a pure TypeScript module: no database or UI calls inside it.
- Port 06 and 08 to TypeScript first. Keep every test name and expected value. Then follow 31.2, 31.9 and Section 26.
- Never change an expected value to make a test pass. If you think a test or the specification is wrong, stop and tell me.

7. DEFINITION OF DONE
Follow Appendix D and Section 21: database and API first, then screen, then tests. A feature is finished only when its screen, API, server-side permission check, audit entry, alerts and tests all work. API shapes follow 17 and Appendix F. No fake buttons, mock responses, TODOs or "coming soon" on finished features.

8. HOW TO WORK
- Build ONE stage at a time, when I send that stage's prompt. Do not start the next.
- Read the named sections in full before coding. Do not rely on a summary.
- Maintain /PROGRESS.md: each section, rule (R), decision (D) and test (T) marked Done, Partial or Not started, with the file that implements it.
- End each stage with: what was built, tests run with real pass and fail counts, what is not done, conflicts found, and what I should click to verify. Never claim a test passed unless you ran it.

FIRST TASK (write no application code yet)
a) List every file in /docs and state whether you can actually read it. For .docx, .pdf and .xlsx, extract the text with a script if needed. If any file is unreadable, stop and tell me.
b) Prove you read the specification: give the title of Section 31, the text of D44 and D75, and the number of acceptance tests that are class A.
c) Propose the folder structure, database tables and your plan for the stages.
d) List conflicts, gaps and risks. Then wait for my approval.
