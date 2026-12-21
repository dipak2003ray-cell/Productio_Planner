# Production Planner: Document Set (version 1.3, 20 December 2026)

CCS Spacemaker SI Private Limited · Divisions SMC, TR (incl. TR – Roofing), Silo
Product owner: Dipak (Finance) · Developer review: Dipak Ray

## Files

| File | What it is | Who needs it |
|---|---|---|
| 01_Production_Planner_Specification_v1.3.docx | Full specification, editable (31 sections, Appendices A to F). Decisions D1 to D75 | Developers, testers, product owner |
| 02_Production_Planner_Specification_v1.3.pdf | Same, read-only | Everyone |
| 03_Test_Findings_and_Prototype_Results.xlsx | Re-run of the test data with the prototype 1.3.1: order results, 21 findings with status, schedule, load, scenarios, suggestions (with D74 column), data checks, Plan Run | Product owner, lead developer |
| 04_Prototype_Plan_Gantt.png | Base plan, 14 to 29 December 2026 | Product owner |
| 04b_Prototype_Plan_Gantt_Rope_D75.png | Plan with the rope (D75): off-path batches placed backward from the due date | Product owner |
| 05_Production_Planner_Test_Dataset.xlsx | Test data (Settings now include split_show_gain_min) | Testers |
| 06_planner_prototype.py | Prototype scheduler 1.3.1, a rule tester, with D74 (visible_split_suggestions), D75 (rope_plan) and the break validator. `python 06_planner_prototype.py 05_Production_Planner_Test_Dataset.xlsx --report` | Lead developer |
| 07_Early_Interactive_UI_Prototype.html | Clickable planning screen with SS+FF link, split suggestions, pools, Operator screen in 3 languages | Product owner, designer |
| 08_planner_tests.py | Executable acceptance tests: 28 of T01 to T90 run today (`python 08_planner_tests.py`); every test has a class (Section 20.3) | Lead developer, testers |
| 09_Wireframes.html | Clickable low-fidelity wireframes of the five main screens (D60) | Product owner, designer |
| 10_make_gantt.py | Draws the two Gantt pictures from the dataset | Lead developer |

## How the specification is organised

Every rule, field, setting, endpoint, alert, permission, test and phase is defined once, in its base section (Sections 4 to 21). Sections 22 to 27 and 30 describe features in detail; Section 31 is the scheduler engine and its solver model (31.10). Sections 28 and 29 are short indexes. Decisions D1 to D75 are in Sections 2.3 and 2.5. Appendix E is the only change log. New in this round: visual design rules (6.4), data migration and go-live plan (17.7), test automation (20.3), solver model (31.10).

## Open (Section 2.6 of the specification)

1. Real open order lines and committed load per group (date not given): test T88, findings 14 and 15.
2. Week of the developer review by Dipak Ray.
3. The scheduler design note was not available when Section 31 was written.
4. Review of the wireframes, then high-fidelity design.
5. Odoo or ERPNext adapter after launch; Gantt library and licence budget (D61).
6. Class E tests (45) become automated tests when the engine and API exist; class U tests (16) run in a browser at the end of each phase.
