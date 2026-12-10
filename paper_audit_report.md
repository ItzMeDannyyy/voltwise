# Comprehensive Research & Technical Audit: VoltWise Capstone Paper

**Manuscript Reviewed:** *VoltWise: An IoT Non-Intrusive Load Monitoring (NILM) System for Smart Home Energy Monitoring and Automated Protection*  
**Review Scope:** Front Matter, Chapters 1–4, All Tables & Figures, Mathematical Formulas, Statistical Computations, References (1–48), and Appendices A–H.

> [!NOTE]
> Because the uploaded manuscript does not include Word document line numbers (except accidental margin line numbers inside Appendix C's form screenshots), every issue below is pinpointed by **exact Chapter/Section, Paragraph, Table/Figure, Cell, and verbatim quote** so you can press `Ctrl + F` in your `.docx` file to locate and fix every item rapidly.

---

## Executive Summary & Defense Readiness Verdict

**Current Status:** **Not Ready for Final Defense (Major Revisions Required)**

The study has a strong, well-motivated practical concept and solid preliminary survey/SUS statistical calculations. However, the manuscript currently suffers from **10 severe cross-document technical contradictions** (mostly caused by editing from an older 5-appliance / 4-relay / dual-PZEM design to a 10-appliance / 2-relay / single-PZEM design without updating all sections and figures), **unfinished evaluation sections (Sections 4.5–4.10)**, **multiple statistical/scale reporting errors**, **citation breaks**, and **urgent errors in the Appendices (including the Curriculum Vitae in Appendix H)**.

### Top 10 Defense-Blocking Issues (Fix Immediately)
1. **5 vs. 10 Appliances & Impossible `K = 5` Clustering:** Text alternates between 5 and 10 appliances, maps `K = 5` clusters to 10 appliances, Figure 2.1 includes a nonexistent **"Water Pump"**, and Section 4.9/4.10 includes a nonexistent **"Laptop"**.
2. **Relay & Sensor Hardware Contradictions:** Text says 2 relays (1×30A, 1×10A) and 1 PZEM-004T; Figures 2.1/2.2 and Table 2.1 say 4 relays (`2×30A`, `2×10A`) and **Dual PZEM-004T**; Schematic B.2 includes an **ST7789 TFT LCD** (omitted from text/BOM) and omits the **Logic-Level Converter** and **Fuse** (listed in Table 2.2/BOM).
3. **Electrical Safety Error in Figure 2.2:** Tier 1 hard limit for the **10A Low-Load Line** is set to **`>= 3000 W`**, which draws **~13.0–13.6 A at 220–230 V**—exceeding the 10A relay's rated capacity!
4. **Unfinished Chapter 4 (Sections 4.5–4.10) & Missing Chapter 5 / Abstract:** Abstract is blank, Section 4.3 is missing, Sections 4.5–4.10 have completely empty tables and 15+ `[insert value]` placeholders, and Chapter 5 is absent.
5. **Pre-Survey Scale Misrepresentation (Table 4.7) & Count Violation (Table 4.6):** Appendix C Part IV used a **Usefulness scale** (`Not useful` to `Very useful`), but Table 4.7 reports it as an **Agreement scale** (`Strongly disagree` to `Strongly agree`). In Table 4.6, "select up to three" has **50 selections from 13 respondents** (maximum possible is $13 \times 3 = 39$).
6. **Mathematical Contradiction in SUS Discussion (Section 4.2.5):** Claims all three lowest scorers gave neutral/unfavorable answers on Item 8, but Table 4.11 shows **9 of 10 (90%)** responded favorably (meaning only **1** respondent was neutral/unfavorable).
7. **Normal Voltage Dead Zone & Ethics Timeline Conflict (Appendix A vs. Ch. 3 & Appendix E):** Chapter 3 defines Normal voltage as `210–230 V` and Swell as `> 245 V` (leaving `230–245 V` unclassified), yet **all normal readings in Appendix A are `238.80–239.30 V`**! Worse, Appendix A timestamps are **`2026-09-25`**, which is **18 days before** the REO Clearance date (`October 13, 2026` in Appendix E).
8. **MERALCO vs. Zamboanga City (ZAMCELCO):** Study is in Zamboanga City (served by ZAMCELCO), yet Chapter 3.10 and Figure 2.1 hardcode **MERALCO** (`₱10.50/kWh`) and claim validation against a 1-month official MERALCO bill.
9. **Technical Evaluators Mismatch ($N = 3$ vs. $N = 1$):** Chapter 3 promises 3 technical evaluators and Cronbach's alpha ≥ 0.70, while Chapter 4.4 reports only 1 evaluator and no reliability coefficient.
10. **Urgent CV Errors (Appendix H):** Danny Dinglasa's CV states an objective seeking a **"part-time Cook or Kitchen Aide position"**, and Erzhad Lutian's CV says he **graduated in May 2025** with a completely different capstone (*Point-of-Sale with Dynamic Pricing*).

---

## Part 1: Critical System-Wide Technical & Architectural Contradictions

| # | Contradiction Area | Conflicting Locations | Exact Conflict | Required Resolution |
|---|---|---|---|---|
| **1** | **Appliance Count & List (5 vs. 10; Water Pump; Laptop)** | Ch. 1 SOP (p. 5), Ch. 2.4, Fig. 2.1 (Boxes I4, O1, O3), Ch. 3.2 (Sprint 3), Ch. 3.6 Phase 2, Ch. 3.8, Table 3.1, Ch. 3.8.1, Ch. 3.12, Ch. 3.13, Ch. 4.9 (Table 4.10), Ch. 4.10 | **10 appliances** in Ch. 1 Scope/Objectives, Ch. 3.5, 3.14, 3.17, 3.18, 4.5. **5 appliances** in Ch. 1 SOP, Fig. 2.1, Ch. 3.6 Phase 2, Table 3.1, Ch. 3.8.1, 3.12, 3.13. **Water Pump** appears in Fig. 2.1 (Boxes I4 & O3). **Laptop** appears in Ch. 4.9 & 4.10. **Rice Cooker** is High-Load in text/Table 2.3, but Low-Load in Fig. 2.1 (Box O3). | Standardize on **one definitive appliance list** across every chapter, table, and diagram. Remove "Water Pump" and "Laptop". If 10 appliances are used, **fix K-Means** (`K = 5` cannot map 1-to-1 to 10 individual appliances; clarify if clustering maps to power-tier states, $K \ge 10$, or dynamic silhouette-selected $K$ as in Appendix D.5). |
| **2** | **Relay Channel Count (2-Ch vs. 4-Ch / Paired Relays)** | Table 2.1 (`4-Ch Relay`), Fig. 2.1 Box O3 (`2× 30A`, `2× 10A`), Fig. 2.2 (`2×30A`, `2×10A`), Ch. 3.9, 3.14, 3.18 (`paired relay channels`) vs. Ch. 1, Table 2.2, Ch. 2.7, Table 2.3, Fig. 3.4, Ch. 3.19, BOM, Fig. B.2 (`1×30A`, `1×10A`) | Leftover text and figures describe a 4-channel (paired) relay setup while hardware tables, schematic, and BOM use a 2-channel setup. | Change all remaining references (`4-Ch Relay`, `2×30A`, `2×10A`, `paired relay channels`, plural `relay channels`) to **2-channel (`1×30A` High-Load on GPIO 26, `1×10A` Low-Load on GPIO 25)**. |
| **3** | **Sensor Count & Hardware Inventory (1 vs. 2 PZEMs; Missing Components)** | Fig. 2.1 (Boxes I1, P1, O2), Fig. 2.2 (top & bottom boxes), Table 2.2, Ch. 3.21 (BOM), Fig. B.2 (Schematic), Appendix D.1 | Fig. 2.1 & 2.2 show **Dual PZEM-004T** (`Serial1`/`Serial2`) and **Dual SCT-013**; text & Appendix D.1 show **1 PZEM-004T** (`Serial2`). BOM lists `Qty 2` PZEM-004T and `Qty 2` LLC (Table 2.2 says `1` LLC; Fig. B.2 shows **0 LLCs**, wiring 5V PZEM TX/RX directly to 3.3V ESP32 GPIO 16/17!). **ST7789 TFT LCD** is in Fig. 2.1, 2.2, B.2, but absent from Ch. 1–3 text, Table 2.2, and BOM. **Fuse** is in Ch. 2.6 & Table 2.2, but absent from Fig. B.2 & BOM. BOM buys both `HLK-PM01` and a `5V 2A Power Adapter`. | Reconcile hardware across **Table 2.2, Ch. 3.19, BOM (Table 3.3), Fig. 2.1, Fig. 2.2, and Fig. B.2**: (a) update Fig. 2.1/2.2 to single PZEM-004T, (b) add ST7789 LCD, fuse, AC outlets/mains wiring to BOM & Table 2.2 (or remove from diagrams if not used), (c) draw the Logic-Level Converter and Fuse on Schematic B.2, and (d) explain why 2 PZEMs and 2 power supplies appear in BOM. |
| **4** | **Relay Control Authority (Strictly Local vs. Cloud ML Trip + Remote Toggle)** | Ch. 2.5, Ch. 3.14, Fig. 3.2, Fig. 3.4, Fig. B.1 vs. Ch. 1, Ch. 2.4, Fig. 2.1, Fig. 2.2, Table 3.1, Ch. 3.9, Appendix D.7 | Ch. 3.14 explicitly says *"relay actuation is not accessible from [mobile app or backend]"* and Fig. 3.4 says *"Monitoring and analysis only / Local, independent of cloud"*. Yet Tier 2 (Fig. 2.2, Ch. 3.9) sends MQTT `relay/set` trip commands from Cloud ML, and Appendix D.7 accepts remote MQTT relay overrides (`applyLineRelay(..., "remote")`). | Decide the true implemented architecture and make every chapter and diagram match: **Tier 1** is autonomous local ESP32 fail-safe (works offline); **Tier 2** and manual overrides operate via MQTT `relay/set` when online. Remove the contradictory claims in Ch. 2.5, 3.14, Fig. 3.2, and Fig. 3.4. |
| **5** | **Tier 1 Cutoff Limits & Tiered Shedding Behavior** | Ch. 2.8 (`I > 28A` immediate), Fig. 2.1 (`3000W / 5500W`), Fig. 2.2 (`Low >= 3000W | High >= 5500W`, 2-read delay), Fig. 3.1 (`I > hard cutoff` immediate), Fig. B.2 & Appendix D.7 (`> maxAllowedPowerWatts` default `3000W`, 2 reads, trips **BOTH** relays) | Five different cutoff rules! Most critically: (a) **3000 W on a 10A 220–230 V line is 13.0–13.6 A**, which violates the 10A relay limit (max safe wattage at 220 V is $\le 2200\text{ W}$ or ~1800–2000 W with margin); (b) Appendix D.7 calls `applyRelays(false, "overpower")`—disconnecting **both** lines instead of shedding High-Load first! | Fix the Low-Load limit in Fig. 2.2 to $\le 2000\text{ W}$ (or $\le 8\text{–}9\text{ A}$), align Ch. 2.8, Fig. 2.2, Fig. 3.1, Fig. B.2, and firmware to one consistent threshold/delay rule, and implement (or honestly document) whether Tier 1 sheds High-Load first or trips both lines. |
| **6** | **K-Means Implementation vs. Methodology Text** | Ch. 2.4, Table 3.1, Ch. 3.8.1 vs. Fig. 2.1 (Box P6) vs. Appendix D.5 | Text says 4 features `[P, I, PF, ΔP]` at 2-s intervals with `K = 5` (or `6`) strictly for NILM. Fig. 2.1 says 16 statistical features on 30-s windows + Power-Plane `(ΔP, ΔQ)` + 95th-percentile distance guardrail. Appendix D.5 loops `min_k..max_k` by silhouette score on 30-s summaries of 6 features and computes a 95th-percentile distance anomaly threshold! | Align Ch. 3.8.1, Table 3.1, Fig. 2.1, and Appendix D.5 so the described feature vector, window size (2 s vs. 30 s), $K$ selection method, and anomaly-distance role match the actual Python code. |
| **7** | **Edge Buffering & NTP Timestamping (Text vs. Firmware Code)** | Ch. 3.3, Ch. 3.4, Ch. 3.5 vs. Appendix D.2 & D.3 | Ch. 3.3 claims a **50-record local ring buffer** during Wi-Fi loss and **NTP epoch timestamps** stamped on the ESP32 (`maintainTimeSync()`). Appendix D.2 shows `if (!mqtt.connected()) return;` (drops sample immediately, no buffer) and stamps `doc["ms"] = nowMs;` (`millis()` uptime, not NTP epoch), while Backend D.3 assigns `const now = new Date()`. | Either include the actual ring-buffer and NTP code in Appendix D.2 (if implemented elsewhere in firmware) or revise Ch. 3.3–3.5 to accurately describe server-side UTC timestamping and current disconnect behavior. |
| **8** | **Normal Voltage Range Dead Zone & Ethics Date Conflict** | Ch. 3.6 Phase 3, Table 3.2 vs. Appendix A CSV logs & Appendix E REO Certificate | Normal is defined as `210–230 V AC`, Sag `< 200 V`, Swell `> 245 V`—leaving **`200–210 V` and `230–245 V` completely undefined**. Every normal reading in Appendix A is **`238.80–239.30 V`**! Furthermore, Appendix A logs are dated **`2026-09-25`**, while Ethics Clearance (Appendix E) was issued **`October 13, 2026`**. | Expand the Normal voltage band to match standard Philippine utility tolerances (e.g., `200–245 V AC` or `207–253 V` for 230 V ±10% per PEC/ERC) so there is **zero unclassified gap** between Sag, Normal, and Swell. Replace Appendix A logs with post-clearance (`>= Oct 13, 2026`) datasets (or explicitly clarify why Sept 25 hardware-only bench data predated REO). |
| **9** | **Utility Provider & Tariff (MERALCO vs. ZAMCELCO)** | Ch. 3.10, Fig. 2.1 (Boxes I3, P4) vs. Title Page, Ch. 3 Ethical Consideration, Ch. 4.1 (Zamboanga City) | Study is conducted in **Zamboanga City**, yet uses **MERALCO** (`₱10.50/kWh`) and claims validation against a 1-month official MERALCO billing statement. Zamboanga City's distribution utility is **ZAMCELCO**, not MERALCO! | Update Ch. 3.10 and Fig. 2.1 to **ZAMCELCO**'s actual residential rate (with citation/bill date), OR explicitly justify why MERALCO's benchmark rate was used as a national reference—and remove the claim of comparing against a 1-month MERALCO bill if only short appliance scenarios (Sec. 4.9) were tested. |
| **10** | **Database Schema (ERD Fig. 3.3) vs. Implementation (Appendix D.4 & Fig. 2.1)** | Fig. 3.3 (ERD) vs. Appendix D.4 (`prisma.energyReading.create`) & Fig. 2.1 (Box P5) | `ENERGY_READING` in Fig. 3.3 lacks `current`, `frequency`, and `powerFactor` columns (which Appendix D.4 writes to the database) and does not mark `device_id` nullable. The `SESSION` table mentioned in Fig. 2.1 (Box P5) is missing from Fig. 3.3. | Regenerate **Figure 3.3 (ERD)** directly from the actual `schema.prisma` file so all tables (`Session`, etc.), columns (`current`, `frequency`, `powerFactor`), and nullability constraints match 100%. |

---

## Part 2: Statistical, Mathematical & Data Integrity Errors

### 2.1 Corrupted Mathematical Equations (Must Re-typeset in Word Equation Editor)
1. **Chapter 3.8.1 — Feature Vector:**
   - *Current text:* `xt=Pt,It,PFt,ΔPt` and `ΔPt=Pt-Pt-1` (plus raw `ΔP = P_t − P_(t−1)` in prose).
   - *Fix:*
     $$\mathbf{x}_t = [P_t,\; I_t,\; PF_t,\; \Delta P_t], \qquad \Delta P_t = P_t - P_{t-1}$$
2. **Chapter 3.8.1 — K-Means Optimization Objective:**
   - *Current text:* `argminSi=1kxt∈Si xt-μi2` (missing both summation symbols $\sum$ and squared Euclidean norm $\|\cdot\|^2$).
   - *Fix:*
     $$\arg\min_{\mathbf{S}} \sum_{i=1}^{k} \sum_{\mathbf{x}_t \in S_i} \|\mathbf{x}_t - \boldsymbol{\mu}_i\|^2$$
3. **Chapter 3.8.1 — Centroid-to-Appliance Mapping:**
   - *Current text:* `a*=argmina∈{1,…,A}μi-ba` (missing norm bars and subscripts).
   - *Fix:*
     $$a^* = \arg\min_{a \in \{1, \dots, A\}} \|\boldsymbol{\mu}_i' - \mathbf{b}_a\|$$
   - **Mathematical Dimensionality Warning:** $\boldsymbol{\mu}_i$ has **4 features** `[P, I, PF, ΔP]` (and is standardized via `StandardScaler`), whereas the prose states matching uses **3 raw features** `(mean Watts, Amps, PF)`. You must explicitly note taking the inverse-transformed 3-feature subvector $\boldsymbol{\mu}_i' = [\mu_{i,P}, \mu_{i,I}, \mu_{i,PF}]$ (or scaling $\mathbf{b}_a$ into the same space) so the vector subtraction is dimensionally valid!
4. **Chapter 3.8.1 — Power Estimation Formula:**
   - *Current text:* `Pa,t=Sa,t×Pbaseline,a`
   - *Fix:* $\hat{P}_{a,t} = S_{a,t} \times P_{\text{baseline},a}$
5. **Chapter 3.8.2 — Missing Feature Vector Formula:**
   - *Current text:* `"For each observation at time (t), the classifier receives a feature vector containing measured electrical parameters and derived features:"` followed by **nothing**!
   - *Fix:* Insert $\mathbf{z}_t = [V_t,\; I_t,\; P_t,\; PF_t,\; f_t,\; \Delta P_t,\; \Delta I_t,\; S_t]$ (or delete the duplicate sentence since the sentence right above already writes `[V, I, P, PF, f, ΔP, ΔI, S]`).
6. **Chapter 3.10 — Electricity Cost Formula:**
   - *Current text:* `Total Energy (kWh)=i=1TPi×Δt3,600×1,000` (missing $\sum$, missing fraction bar, uses $i$ while the explanation below uses $P_t$).
   - *Fix:*
     $$\text{Total Energy (kWh)} = \sum_{t=1}^{T} \frac{P_t \times \Delta t}{3{,}600 \times 1{,}000}$$
     where $P_t$ is active power in Watts and $\Delta t$ is the sampling interval in seconds ($\Delta t = 2\text{ s}$).
7. **Chapter 4.4.1 — ISO/IEC 25010 Mean Rating Formula:**
   - *Current text:* `xxn` with `x = Mean rating` and `x = Sum of the ratings` (same symbol `x` for two different quantities!).
   - *Fix:*
     $$\bar{x} = \frac{\sum x}{n}$$
     where $\bar{x}$ = Mean rating, $\sum x$ = Sum of ratings, and $n$ = Number of evaluation statements.

### 2.2 Statistical & Data Integrity Errors in Chapter 4
1. **Table 4.6 (`Most helpful for investigating a high bill (up to three)`): Impossible Selection Count ($50 > 39$)**
   - With $n = 13$ respondents selecting **up to three** choices, the maximum possible total count is $13 \times 3 = 39$.
   - The table's frequencies sum to $9 + 9 + 9 + 9 + 7 + 7 = \mathbf{50}$ selections (average 3.85 per respondent).
   - *Fix:* Audit the raw Google Form data. Because Google Forms did not enforce a 3-checkbox ceiling (see Appendix C Item 19), explicitly disclose that respondents selected more than three options despite the prompt, or re-tabulate if data entry was duplicated.
2. **Section 4.1.4 & Table 4.7 (`Acceptance of the Proposed Features`): Wrong Likert Scale Labels!**
   - Appendix C (Pre-Survey Part IV, Items 20–27) explicitly used a **Usefulness scale**: `1 = Not useful, 2 = Slightly useful, 3 = Moderately useful, 4 = Useful, 5 = Very useful`.
   - Yet Section 4.1.4 and Table 4.7 describe and interpret it as an **Agreement scale** (`Strongly disagree` to `Strongly agree`)!
   - *Fix:* Rename section/table to **Perceived Usefulness of the Proposed Features** and change the interpretation legend to: `4.21–5.00 Very useful; 3.41–4.20 Useful; 2.61–3.40 Moderately useful; 1.81–2.60 Slightly useful; 1.00–1.80 Not useful`. (The computed weighted means—4.46 to 4.69, overall 4.60—are arithmetically correct!)
3. **Section 4.2.5 (`SUS Discussion`): Direct Mathematical Contradiction with Table 4.11**
   - *Statement in Ch. 4.2.5 (Para 3):* `"The three lowest scores came from VOLT-R06, VOLT-R07, and VOLT-R10. All three agreed that they would need technical support (Item 4) and gave neutral or unfavorable answers on Items 8 and 10."`
   - *Why it is FALSE:* Table 4.11 shows **Item 8** had **`9 (90%)` favorable responses** out of 10—meaning **at most ONE respondent** gave a neutral or unfavorable answer on Item 8, NOT all three!
   - *Fix:* Check raw responses for VOLT-R06, VOLT-R07, and VOLT-R10 across all 10 items and correct the exact item numbers cited in Section 4.2.5.
4. **Section 4.1.6 & 4.2.5: Unedited AI-Drafted Phrasing ("likely selected", "should be confirmed")**
   - Ch. 4.1.6: `"the likely non-random selection of respondents"` — You know how you sampled them (purposive sampling, Ch. 3.6.1); don't guess!
   - Ch. 4.2.5: `"The respondents were likely selected through purposive or convenience sampling, as with the pre-survey."` — Replace `"were likely selected"` with `"were selected through purposive sampling"`.
   - Ch. 4.2.5: `"This is an interpretation, and it should be confirmed with the respondents' open-ended comments."` — Your SUS form (Appendix C) includes 3 open-ended comment questions; actually summarize those comments here instead of leaving a to-do note!
5. **Section 4.4 (`ISO/IEC 25010 Evaluation`): $N = 1$ vs. $N = 3$ Evaluators & Missing Cronbach's Alpha**
   - Ch. 3.6 Phase 4 & Ch. 3.6.1 specify **`N = 3` technical evaluators** and **Cronbach's alpha ($\ge 0.70$)**.
   - Ch. 4.4 reports only **`1` technical evaluator** and omits Cronbach's alpha (which is undefined for $N=1$).
   - *Note:* All arithmetic means in Ch. 4.4 (`3.67, 4.25, 3.40, 3.60, 3.60, 4.00`, and overall $112/30 = 3.73$) are **correct**—just state explicitly that Overall Mean `3.73` is the item-weighted mean across all 30 items ($112 / 30$).
   - *Fix:* Collect evaluations from **2 more qualified technical evaluators** to fulfill Chapter 3's $N=3$ design, OR formally revise Chapter 3 to match $N=1$ (though $N=3$ is strongly preferred by defense panels) and remove the Cronbach's alpha claim if $N < 3$.
6. **Ch. 3.6 Phase 3: Unrealistic Overload Test Threshold**
   - States `"predefined software testing threshold such as 1000 W / 5 A"`.
   - First, at 230 V, 1000 W is 4.35 A (not 5 A). Second, your own Appendix A shows the Air Conditioner alone draws **1,303–1,715 W** in normal operation (and 3,665 W startup inrush)—meaning a 1000 W threshold would misclassify normal AC use as an overload! Specify exact safe test thresholds per scenario.

---

## Part 3: Missing & Unfinished Content Inventory

| Location | Status | What Needs to Be Added / Completed |
|---|---|---|
| **Approval Sheet** (TOC p. ii) | Missing | Insert WMSU Approval Sheet page. |
| **Abstract** (TOC p. iii) | Blank heading | Write 150–300 word structured Abstract (context, objectives, methodology, key quantitative findings, conclusion) after completing Ch. 4. |
| **List of Abbreviations** (TOC p. vii) | Missing | Insert alphabetized list (AC, CT, DC, DMM, ESP32, GPIO, ILM, IoT, LLC, MAE, MAPE, MQTT, NDE, NILM, NTP, PDR, PEC, PF, RF, RMS, SPI, SSE, SUS, TLS, UART, UAT, etc.). |
| **Section 1.3 Purpose and Description** (TOC p. 5) | Missing | Add Section 1.3 between Statement of the Problem and Objectives (or remove from TOC if WMSU format omits it). |
| **Section 3.26 Compatibility Definition** | Missing | Add the missing bullet definition for `Compatibility` alongside the other 5 ISO/IEC 25010 characteristics. |
| **Section 3.15 & 3.16 Narrative** | Missing | Add explanatory text describing Figure 3.3 (ERD) and Figure 3.4 (System Architecture). |
| **Section 3.18 Referenced Diagrams** | Missing | Text references `"data flow diagrams, and use case diagram presented in the preceding sections"`, which do not exist—either add DFD & Use Case diagrams or remove the reference. |
| **Section 4.3** | Skipped entirely | Numbering jumps from 4.2 to 4.4—either insert the intended section (e.g., System Implementation / Prototype & UI Screenshots) or renumber 4.4→4.3 onward. |
| **Section 4.5 (Measurement Accuracy)** | Empty table, no text | Populate all 10 appliances with 30-trial reference vs. VoltWise readings, specify units (V, A, W), compute MAPE (verify $\le 2.0\%$ target from Sec. 3.25), and add discussion. |
| **Section 4.6.1 & 4.6.2 (ML Evaluation)** | Empty tables, no text | Populate K-Means metrics (Elbow plot, Silhouette, ON/OFF Accuracy/F1, MAE, NDE, Confusion Matrix) and Random Forest metrics (Accuracy, Precision, Recall, F1, ROC-AUC, subtype breakdown, Confusion Matrix) + discussion. |
| **Section 4.7 / 4.8.1 & 4.8.2 (Relay & Protection)** | Empty tables, raw prompt text | Expand Table 4.8 from 3 rows to summarize **30 trials per channel** (per Sec. 3.25), fill Table 4.9, delete `"Discuss whether..."` prompt text, and write actual discussion. |
| **Section 4.9 (Estimated-Cost Calculation)** | Empty table, wrong appliance | Replace `LAPTOP` with an actual target appliance (or test all 10 / 1-month cumulative billing per Sec. 3.10), populate data, delete `"Discuss the differences..."` prompt text, and write discussion. |
| **Section 4.10 (Summary of Evaluation)** | 15+ `[insert value]` placeholders, empty Table 4.11 | Fill all bracketed placeholders, add **Objective 6** to Table 4.11, and populate all rows. |
| **Missing Tests Promised in Ch. 3** | Omitted from Ch. 4 | Add results for **Software Testing** (Unit, Integration, E2E — Sec. 3.23) and **MQTT Latency & 1-hr/24-hr PDR** (Sec. 3.25). |
| **Missing Figures / Charts / Screenshots in Ch. 4** | Zero visuals | Ch. 4 intro promises `"Tables, figures, and screenshots"`, yet has none. Add hardware prototype photos, mobile dashboard screenshots, Elbow/Silhouette plot, Confusion Matrices, and load-shedding timeline graphs. |
| **Chapter 5 (Summary, Conclusions, Recommendations)** | Missing | Add Chapter 5 (if required by WMSU Capstone format) and list it in TOC. |
| **Appendix D.6 (`Random Forest Training and Prediction`)** | Blank heading | Add actual Random Forest training/inference code screenshot and explanation. |
| **Appendix F (`Plagiarism Report`) & Appendix G (`Critique/Editing Certificate`)** | Blank headings | Attach Turnitin/plagiarism report and signed editing certificate. |

---

## Part 4: Structural, Numbering & Formatting Errors

1. **Title Page Header & Logos:**
   - The university header text (`Republic of the Philippines... Zamboanga City`) is **duplicated twice**.
   - **Conflicting Logos:** Remove the outdated **"INSTITUTE OF COMPUTER STUDIES"** logo (keep only the official **WMSU Seal** and **College of Computing Studies** seal).
   - Remove the trailing period `.` at the end of the capstone title.
   - Verify graduation/submission date (`June 2027` vs. REO clearance Oct 2026–Oct 2027).
2. **TOC vs. Body Discrepancies:**
   - Headings in Chapters 1, 2, and 3 are **unnumbered** in the body, while TOC uses `1.1–1.7`, `2.1–2.10`, `3.1–3.26` (and Chapter 4 uses `4.1–4.10`). Number all chapter headings consistently.
   - TOC says `1.1 Project Context`; body says `Background of the Study`.
   - TOC says `Methodology` (Title Case) instead of `METHODOLOGY` (ALL CAPS).
   - `ETHICAL CONSIDERATION`, **all of Chapter 4**, and **REFERENCES** are missing from TOC.
   - `CURRICULUM VITAE` appears twice with conflicting page numbers: TOC p. `92` vs. List of Appendices (`Appendix H`) p. `152`.
3. **Chapter 4 Table Numbering Collision (Severe):**
   - `Table 4.1`–`Table 4.12` are used in Sections 4.1–4.2.
   - Sections 4.4–4.6 contain **12 unnumbered tables** (9 in 4.4, 1 in 4.5, 2 in 4.6).
   - Sections 4.8.1–4.10 **reuse `Table 4.8`, `Table 4.9`, `Table 4.10`, `Table 4.11`**!
   - *Fix:* Number EVERY table sequentially (`Table 4.1` through `Table 4.28`) and add all of them to the **List of Tables**.
4. **Chapter 4 Section Numbering Jump:**
   - `4.2` → `4.4` (missing `4.3`).
   - `4.7 Relay Response and Automated Protection` → subsections labeled `4.8.1` and `4.8.2` (should be `4.7.1` and `4.7.2`, then `4.8 Estimated-Cost Calculation`, `4.9 Summary...`).
5. **Missing Table Captions & Misplaced Figures:**
   - Add captions above **Table 3.1** (`Machine Learning Architecture Summary`), **Table 3.2** (`Electrical Operating Classes`), and **Table 3.3** (`Developmental Tools and Cost` — align title with List of Tables `Development Tools and Cost`).
   - **Figure 3.2** image is placed *above* the `System Design` heading while its caption is *below*. Move image + caption together below the heading.
   - **Figure 3.4** caption says `System Architecture Design`, while List of Figures and Section 3.16 heading say `System Architecture Diagram`.
   - Update all page numbers in TOC, List of Tables, List of Figures, and List of Appendices after final edits (e.g., List of Figures says Fig. 3.1 is p. 66, while TOC says Sec. 3.9 is p. 61).

---

## Part 5: Section-by-Section Verbatim Text, Grammar & Statement Fixes

### Front Matter & Chapter 1
| Location | Current Statement / Issue | Recommended Fix |
|---|---|---|
| **Acknowledgment, Para 4** | `Engr Jeric Cesar Enriquez` | `Engr. Jeric Cesar Enriquez` (add period; also verify titles/honorifics for Edwin Arip, Jason Catadman, Ryan Abella). |
| **Ch. 1 Background, Para 4** | `...collect electrical measurements and sending it to software programs for storage, analysis, and visualization.[16].` | `...collect electrical measurements and send them to software programs for storage, analysis, and visualization [16].` |
| **Ch. 1 Background, Para 5** | `...historical monitoring. [21].` | `...historical monitoring [21].` (Also verify [21] supports circuit-breaker limitations; [21] is an anomaly-detection SLR.) |
| **Ch. 1 Background, Para 6** | `VoltWise seperates connected loads...` | `VoltWise separates connected loads...` |
| **Ch. 1 Background, Para 9** | `...estimate the operating states the appliances.` and `CP` | `...estimate the operating states of the appliances.` Replace `CP` with `cellphone charger` everywhere in the paper. |
| **Ch. 1 Background, Para 12** | `...4 to 6 times their nominal operating current ` | Add missing period at end of sentence. |
| **Ch. 1 Background, Para 13** | `According to Çetintürk and Hacıoğlu [33], discussed that...` and `Additionally, Konuhova [32] also showed...` | `Çetintürk and Hacıoğlu [33] discussed that...` and `Additionally, Konuhova [32] showed...` |
| **Ch. 1 SOP, Para 4** | `...focusing on a predefined set of five target appliances.` | Change `five` to `ten` (to match Objectives & Scope). |
| **Ch. 1 Specific Objectives** | Unnumbered list; Obj 4: `30A relay channel ... and 10A relay channels` | Number objectives `1.` to `6.`; fix to `a 30A relay channel ... and a 10A relay channel`. |
| **Ch. 1 Scope, Para 2–3** | `10A channels`; `constrained to ESP32 microcontroller, PZEM-004T v3.0 module` | `a 10A channel`; `constrained to an ESP32 microcontroller, a PZEM-004T v3.0 module` |
| **Ch. 1 Significance** | `` `Primary Beneficiaries ``; `United Nation's`; `two channel`; missing period on last sentence | Remove stray backtick `` ` ``; change to `United Nations'`; `two-channel`; add period after `automated electrical load control.` |

### Chapter 2
| Location | Current Statement / Issue | Recommended Fix |
|---|---|---|
| **Ch. 2.1.1, Para 1** | `control how electricity they use`; `tools to measure and electricity send information` | `control how much electricity they use`; `tools to measure electricity, send information` |
| **Ch. 2.1.1, Para 3, 5, 6, 7** | `collected ... and send them`; `monitor real-time electricity monitoring`; `with electricity-consumption.`; `does not directly tell` | `collected ... and sent it`; `perform real-time electricity monitoring`; `with electricity-consumption data.`; `does not directly identify` |
| **Ch. 2.1.2, Para 1–7** | Missing periods (Para 1, 5); `estimates appliance the operation`; `this approach have a potential`; `have use NILM and improve`; `simultaneously.[31]`; `implementations focuses`; `align to` | Add periods; `estimates appliance operation`; `this approach has the potential`; `have used NILM and improved`; `simultaneously [31].`; `implementations focus`; `align with` |
| **Ch. 2.1.3, Para 2, 3, 5, 8** | `platforms[29]`; `found that MQTT as one`; `Adriansyah et al [15]`; `information data`; Magtibay para ends with `[24],[25].`; Para 8 missing period | `platforms [29]`; `identified MQTT as one`; `Adriansyah et al. [15]`; `data`; remove `[24],[25]` (those are relay datasheets, not Magtibay!); add period at end of Para 8. |
| **Ch. 2.1.4, Para 3–6** | `utilized the deep neural networks`; `Deng et al. [21] has discussed`; `for forecasting and optimization as related literature only.`; `studies shows`; `at the building.` | `utilized deep neural networks`; `Deng et al. [21] discussed`; remove leftover editing note `as related literature only`; `studies show`; `at the building level.` |
| **Ch. 2.1.5, Para 1, 4, 6, 7, 8** | `identify the early identification` (missing period); `H. Alraeesi. [35] demonstrated ... algorithm demonstrated that`; `EL-Hadad`; missing period Para 7; `Chapter III` | `enable the early identification` (+ period); `Alraeesi [35] demonstrated a machine-learning fault detection framework utilizing Random Forest and showed that...`; `El-Hadad`; add period; `Chapter 3`. |
| **Ch. 2.1.6, Para 4–5** | `clusters requires to be interpreted`; `computational resource` | `clusters need to be interpreted`; `computational resources` |
| **Ch. 2.1.7, Para 3–4** | `monitoring subsystem obtain`; `Chapter III` | `monitoring subsystem obtains`; `Chapter 3` |
| **Ch. 2.1.8, Para 5–8** | `Qais et al. [45]` (wrong ref!); Paras 6–8 repeat the same "future scope" point 3 times | Fix missing `Qais et al.` reference and renumber `[45]–[48]`; condense Paras 6–8 into one concise paragraph. |
| **Ch. 2.2 Synthesis** | `Low Cost ( PHP 5,000.00)`; run-on paragraph missing all periods & citations; `instead of branch metering instead`; `microcontrollers 1 rapid telemetry`; **`PHP 5.000.000`**; **`( 2.0s, 2,1)`**; `Volt Wise`; trailing semicolon `;` | Fix to `(≤ PHP 5,000.00)`; break into clean sentences with `[1]`, `[11]`, `[12]`, `[17]`; remove duplicate `instead`; remove stray `1`; fix **`PHP 5,000.00`** and **`(≤ 2.0 s)`**; change `Volt Wise` → `VoltWise`; end with period. |
| **Ch. 2.3 Summary** | Missing period at end (`Philippine context`) | Add period. |
| **Ch. 2.4 Theoretical Framework** | `4--6 seconds` (raw LaTeX hyphen); `k=5` mapped to `ten target appliances` | `4–6 seconds`; reconcile $K$ with appliance count. |
| **Ch. 2.5 Conceptual Framework** | `Input–Process–Output structure The inputs`; `entrance to the laboratory` | Add period after `structure.`; change `laboratory` to `residential test circuit` (for consistency with Ch. 3.6). |
| **Ch. 2.6 Safety Note** | `capabilities of this prototype is` | `capabilities of this prototype are` |
| **Ch. 2.7 Relay Rationale** | `Their rated contact capacity`; `CP` | `Its rated contact capacity`; `cellphone charger` |
| **Ch. 2.8, 2.9, 2.10** | Missing periods at ends of intro (2.8, 2.10) and all 3 paragraphs of 2.9 | Add missing periods. Verify `[31, 32]` in Tier 2 (Konuhova [32] covers induction-motor re-acceleration, not a 4–6 s RF confidence window). |

### Chapter 3 & Ethical Consideration
| Location | Current Statement / Issue | Recommended Fix |
|---|---|---|
| **Ch. 3.5 & 3.24** | `Cellphone` / `cellphone` | `cellphone charger` (consistent with Ch. 1, Ch. 3.6, Ch. 4.1). |
| **Ch. 3.6, Para 6 & Ch. 3.26** | `Volt Wise` (space) | `VoltWise` |
| **Ch. 3.6 Phase 4** | `A total of 3 IT or engineering-related evaluators.` (fragment) | `A total of three (3) IT or engineering-related evaluators are selected to assess the system.` (Also align with actual $N$ in Ch. 4.4.) |
| **Ch. 3.6.1** | `((N = 3))Three (3)` and `((N = 10))Ten (10)`; includes `maintainability` | Fix to `(N = 3)` + newline; `(N = 10)` + newline; remove `maintainability` (contradicts Sec. 3.26); add Pre-Survey group (`n = 13`). |
| **Ch. 3.12** | `five target appliance categories`; ends with `electrical conditions/` | `ten target appliance categories` (or align); replace `/` with `.`. |
| **Ch. 3.14, Para 1** | `The VoltWise is designed` | `VoltWise is designed` |
| **Ch. 3.19.1 & 3.19.2** | `uses 30A relay channel`; `One 30A relay channels are`; `One 10A relay channels are` | `uses one 30A relay channel`; `One 30A relay channel is`; `One 10A relay channel is` |
| **Ch. 3.20, Para 4** | `The supervised electrical condition monitoring system employs the use of K-Means...` | **Error:** K-Means is **unsupervised**. Rewrite: `The analytical subsystem employs unsupervised K-Means clustering for restricted NILM and a supervised Random Forest classifier for electrical anomaly classification.` |
| **Ch. 3.26 (UAT)** | `maintain` (Para 4); `will be completed shall use a five-point Likert scaled`; `Demonstration of the VoltWise System Prior to...` | `maintains`; `will use a five-point Likert scale`; add colon or newline after `Demonstration of the VoltWise System`. |
| **Ethical Consideration** | Singular `the researcher` throughout; mixed past/future tense; `collection of the date`; `any informations`; `against them.Vulnerability:`; `household that owns`; `adherance`; **`All transcripts will be analyzed solely for thematic identification`**; `locked filling cabinet`; `personal owned`; `invetigation sheets`; `physical datas`; `run through shredding machine` | Change to `the researchers`; unify verb tense (past tense for completed study); fix typos (`data`, `information`, newline before `Vulnerability:`, `households that own`, `adherence`, `filing cabinet`, `personally owned`, `evaluation sheets`, `physical data`, `a shredding machine`); **DELETE the "transcripts / thematic identification" sentence** (copy-paste artifact from a qualitative interview study!). |

### Chapter 4
| Location | Current Statement / Issue | Recommended Fix |
|---|---|---|
| **Ch. 4.1.6 & 4.2.5** | `likely non-random selection`; `were likely selected`; `should be confirmed with the respondents' open-ended comments` | Replace speculative AI-sounding prose with definitive researcher statements and report actual open-ended SUS feedback. |
| **Ch. 4.2.3 & 4.2.4** | Missing period after `negative item` (4.2.3); stray space in `Usability subscale .` (4.2.4) | Add period; remove stray space; add IEEE citation `[46]` for Usability/Learnability subscales. |
| **Ch. 4.8.2 & 4.9** | Raw template prompts left in body (`Discuss whether the system...`, `Discuss the differences...`) | Replace prompts with actual discussion once test data are populated. |
| **Ch. 4.10** | 15+ unfilled `[insert value]` / `[describe ...]` placeholders; mentions `Laptop` | Populate with real experimental metrics and align appliance list. |

---

## Part 6: Table-by-Table & Figure-by-Figure Audit

### Tables Audit
- **Table 1.1 (`Definition of Terms`):**
  - *Edge Telemetry Layer* & *ESP32 Microcontroller*: Remove `"high-frequency sampling"` (0.5 Hz / 2 s is **low-frequency** sampling, per Ch. 3.3). Fix `"is stationed"` → `"stationed"`.
  - *Inrush Current*: Broaden definition beyond power-outage restoration to include motor/inductive load startup.
  - *Anomaly Detection*: Fix typo `uncharacteristics` → `uncharacteristic`.
  - Sort terms alphabetically.
- **Table 2.1 (`Comparison Table`):**
  - Remove blank top row (`<td colspan=6/>`).
  - **Cell (`NILM Disaggregation`, `Green Switch [17]`):** Change **`Yes`** → **`No`** (Green Switch did not do NILM; contradicts your own Synthesis text!).
  - **Cell (`Low Cost`, `Green Switch [17]`):** Currently `No (ILM Nodes)` — contradicts Synthesis text (`"Magtibay, created a low cost system"`). Align both!
  - **Cell (`Protective Control`, `Proposed Study`):** Change `Yes (4-Ch Relay)` → **`Yes (2-Ch Relay)`**.
- **Table 2.2 (`Electrical Safety and Hardware Specifications`):**
  - Change `High-Load Relay Modules` (`1 × ... relays`) → singular `Module` / `relay` (same for Low-Load).
  - Add `ST7789 TFT LCD` (if retained in schematic) and reconcile LLC quantity with BOM.
- **Table 2.3 (`Clustered Line Control Configurations`):**
  - Replace `CP` with `Cellphone charger`; standardize capitalization and remove trailing period in Row 2.
- **Table 3.1 (`Machine Learning Architecture Summary`):**
  - Add missing caption above table.
  - Fix `K=5` / `five target appliance categories` vs. `ten target appliances` internal contradiction.
- **Table 3.2 (`Electrical Operating Classes`):**
  - Add missing caption above table.
  - Close the voltage dead zone (`200–210 V` and `230–245 V` currently belong to neither Normal nor Abnormal!).
- **Table 3.3 (`Developmental Tools and Cost`):**
  - Add `Table 3.3:` caption; fix formatting `₱1340.00` → `₱1,340.00` and `₱170.0` → `₱170.00`. (Grand total **₱3,341.00** is arithmetically verified.)
  - Add missing software (`Python / FastAPI / scikit-learn`, `HiveMQ MQTT Broker`, `PlatformIO / Arduino IDE`) and missing hardware (`ST7789 TFT LCD`, `Fuse & Holder`, `AC Outlets / 12–14 AWG Mains Wiring`, and clarify if `SCT-013` is bundled with PZEM-004T). Explain dual power supplies (`HLK-PM01` + `5V 2A Adapter`) and `Qty 2` PZEM/LLC.
- **Tables 4.3, 4.5, 4.6:** Clarify which sub-items are multi-select; remove stray `*` in `*Note:` (or place `*` on the multi-select item label). Fix Table 4.6's `50 > 39` selection violation.
- **Table 4.7:** Change `Strongly agree` scale to `Very useful` scale to match Appendix C Part IV.
- **Table 4.9 (`Pre-Survey Findings`):** Clarify `SMS as secondary` is a future enhancement (not currently implemented).
- **Table 4.10 (`SUS Scores`):** Cite `[47]` instead of plain `Sauro and Lewis`.
- **Tables in 4.4–4.10:** Number all unnumbered tables sequentially, resolve duplicate `Table 4.8–4.11` numbers, populate all empty evaluation tables, remove `LAPTOP` from Cost Table, and add `Objective 6` to Summary Table.

### Figures & Schematics Audit
- **Figure 2.1 (`Conceptual Framework`):** Redraw/update 6 boxes: (1) `I1/P1`: single PZEM-004T & SCT-013 (not Dual), (2) `I3/P4`: ZAMCELCO rate (not MERALCO) & safe Watt limits, (3) `I4/O1`: 10 target appliances (remove Water Pump & 5-appliance label), (4) `P6`: match actual K-Means features/window, (5) `O3`: `1×30A` & `1×10A` (not `2×30A` & `2×10A`) and move Rice Cooker to High-Load, (6) `O2`: reconcile ST7789 TFT LCD with text/BOM.
- **Figure 2.2 (`Dual-Tier Automated Protection Flowchart`):** Fix 4 errors: (1) Top box: single PZEM-004T (not Dual), (2) Tier 1 Low-Load limit: **`Low >= 3000 W` exceeds 10A relay rating**—lower to $\le 2000\text{ W}$ (or $\le 9\text{ A}$), (3) Red cutoff box: change `2×30A` / `2×10A` to `1×30A` / `1×10A`, (4) Bottom box: reconcile ST7789 LCD with BOM/text.
- **Figure 3.1 (`Dual-Tier Protection Logic`):** Align Tier 1 with Figure 2.2 (either both show 2-read inrush filter or clarify why Tier 1 is immediate for hard current cutoff vs. 2-read overpower cutoff).
- **Figure 3.2 (`System Design`):** Fix placement (below heading, not above) and align right-hand `ESP32 Protection Logic (independent)` with Tier 2 Cloud ML trip (if Tier 2 trips relays).
- **Figure 3.3 (`Entity Relationship Diagram`):** Add `current`, `frequency`, `powerFactor` to `ENERGY_READING`; mark `device_id` nullable; add `SESSION` table if present in Prisma schema.
- **Figure 3.4 & Figure B.1 (`System Architecture`):** Change `e.g. Mosquitto / EMQX` to `HiveMQ Cloud (TLS 8883)` (per Fig. 2.1/2.2); resolve `Monitoring and analysis only` vs. Tier 2 ML trip; remove duplicate Figure B.1 or differentiate Appendix B.
- **Figure B.2 (`Wiring & Safety Isolation Schematic`):**
  1. Add the **Logic-Level Converter** between 5V PZEM TX/RX and 3.3V ESP32 GPIO 16/17 (or clarify if PZEM was modified for 3.3V).
  2. Add **Fuse protection** on AC Mains Input (claimed in Ch. 2.6 & Table 2.2).
  3. Fix safety highlight #4 (`trips both relays above safety limit (default 3000W)`) to match tiered load-shedding logic.
  4. Have your Licensed Electrical Engineer **sign and complete Page 2 (`EE Review Sign-Off`)** before final binding!

---

## Part 7: References & Citation Integrity Audit

1. **Broken / Missing Citations (Must Fix):**
   - **Ch. 2.1.8 cites `Qais et al. [45]`**, but **`[45]` in References is `J. R. Lewis (2018)` (SUS paper)!** Add the full Qais et al. reference and shift `[45]–[48]` to `[46]–[49]` (and update any citations accordingly).
   - **Ch. 4.2.1 cites `(Brooke, 1996)`** — **MISSING from References!** Add J. Brooke (1996) and cite using IEEE `[#]`.
   - **Ch. 4.2.2 cites `(Bangor et al., 2008)`** — **MISSING from References!** Add A. Bangor, P. T. Kortum, and J. T. Miller (2008) and cite using IEEE `[#]`.
2. **Uncited References (Remove or Cite in Body):**
   - **`[38]`** Kelly & Knottenbelt (2015, UK-DALE) — never cited in text.
   - **`[45]`** Lewis (2018), **`[46]`** Lewis & Sauro (2017), **`[47]`** Sauro & Lewis (2016), **`[48]`** Vlachogianni & Tselios (2022) — never cited using IEEE `[#]` brackets (cite `[45]–[47]` in Ch. 4.2; cite or remove `[48]`).
3. **Citation Style & Formatting Fixes:**
   - Convert APA citations in Chapter 4.2 (`Brooke, 1996`, `Bangor et al., 2008`, `Sauro and Lewis`) to **IEEE bracket style** (`[#]`) for consistency with Chapters 1–3.
   - **`[9]`** Xiang et al. (2025): Add missing journal title/volume/issue (e.g., *Energies*, vol. 19, no. 8, Art. no. 1883 — verify exact year/volume for DOI `10.3390/en19081883`).
   - **`[13]`** Pawar et al. (2023): Add missing volume, issue, and page numbers.
   - **`[14]`** `M. G. M` in References vs. `Madhu G [14]` in Ch. 2.1.3 text — standardize author name (`G. M. Madhu`).
   - Standardize all quotation marks (`“...”` vs. `"..."`) and DOI format (`doi: 10.xxxx/...`) across `[1]–[48]`. Fix `[26]` (`2020 TI.com.`) and `[27]` (`Eaton, Fuseology. “Overcurrent protection fundamentals”,`).

---

## Part 8: Appendices A–H Forensic Audit

- **Appendix A (`Data Collected`):**
  - Move the Air Conditioner screenshot **below** the `Appendix A: Data Collected` heading.
  - Re-capture the Refrigerator screenshot so left line numbers and bottom rows are not clipped.
  - Address the **`2026-09-25`** timestamp (predates Oct 13, 2026 REO clearance) and **`238.80–239.30 V`** readings (outside Ch. 3's `210–230 V` Normal range).
  - Include sample datasets for the remaining appliances (or state explicitly that these are representative excerpts).
- **Appendix B (`System Design`):**
  - Update Figure B.1 & Figure B.2 per Part 6 above; obtain EE sign-off on Page 2 of Figure B.2.
- **Appendix C (`Evaluation Tool`):**
  - Move Page 1 of the ISO/IEC 25010 form **below** the `Appendix C: Evaluation Tool` heading.
  - **Turn OFF Word margin line numbers** and re-export both the ISO/IEC 25010 form (`1–21`) and the SUS form (`1–41`, where numbers overlap the WMSU seal!).
  - Standardize ISO/IEC 25010 header capitalization (`Functionality`/`Usability` vs. `PERFORMANCE EFFICIENCY`/etc.).
  - Fix Pre-Survey Google Form double numbering (`4. 1.`, `5. 2.`, ... `30. 27.`) and Q11 typo (`Difficulty` → `Difficult`) if re-exporting a clean template; note that Part IV uses a Usefulness scale.
- **Appendix D (`Relevant Source Code`):**
  - **D.2:** Reconcile missing ring buffer and `millis()` vs. NTP epoch with Ch. 3.3–3.4.
  - **D.5:** Reconcile dynamic `best_k`, 30-s summaries, and 95th-percentile distance anomaly threshold with Ch. 3.8.1.
  - **D.6:** **Populate the missing Random Forest training & prediction code!**
  - **D.7:** Reconcile simultaneous dual-relay cutoff (`applyRelays(false, "overpower")`) and remote MQTT override with Ch. 3.9 & 3.14.
  - **D.8 (2nd image):** **Retake the screenshot!** Raw Markdown (` ``` `, prose sentence, ` ```tsx `) was accidentally pasted inside the code-image generator!
- **Appendix E (`Ethical Clearance`):**
  - Fix broken heading **`Appendix E: Ethical Cleara [image] nce`** → place heading cleanly above the image.
  - Rescan both REO pages **without the `CS Scanned with CamScanner` watermark**.
- **Appendix F & G:** Insert the Plagiarism Report and Research Critique/Editing Certificate.
- **Appendix H (`Curriculum Vitae`) — URGENT FIXES:**
  1. **Danny Jr. D.P. Dinglasa:** **REPLACE IMMEDIATELY!** Objective currently says *"seeking a part-time Cook or Kitchen Aide position. Willing to learn food preparation procedures..."*! Fix missing spaces before dates (`University2023`, `SATIS-FACTION2025`, `OrientationJune 2026`), and add VoltWise to Projects.
  2. **Benedict Caraca Jambre:** Replace the blurry, low-resolution image with a crisp, high-DPI version (left edge of letters and phone number are clipped). Add VoltWise to Projects.
  3. **Erzhad Dominic S. Lutian:** Fix the graduation timeline (`August 2021 – May 2025` / `"graduate"` contradicts a 2026–2027 BSIT Capstone!) and replace/update the 2024–2025 POS Capstone entry so it reflects his current BSIT enrollment and the VoltWise Capstone Project.
  4. Format all three CVs using **one uniform academic template**.

---

## Part 9: Prioritized Fix Checklist

### P0 — Critical Blockers (Do Before Anything Else)
- [ ] Complete all missing experimental data & discussions in **Sections 4.5–4.10**, **Abstract**, **Chapter 5**, **Appendix D.6**, **F**, and **G**.
- [ ] Replace **Danny's Cook/Kitchen Aide CV**, update **Erzhad's 2025 graduate/POS CV**, and re-export **Benedict's blurry CV** in a unified format.
- [ ] Fix **Table 4.7** (Usefulness scale vs. Agreement scale), **Table 4.6** (`50 > 39` selections), and **Section 4.2.5** (Item 8 mathematical contradiction).
- [ ] Resolve the **5 vs. 10 appliance** / `K = 5` / `Water Pump` / `Laptop` contradictions across all chapters and diagrams.
- [ ] Fix **Figure 2.2**'s unsafe `Low >= 3000 W` threshold on a 10A relay, and close the **`200–210 V` / `230–245 V` voltage dead zone** (making `238.8–239.3 V` in Appendix A validly Normal).
- [ ] Address the **Appendix A (`2026-09-25`) vs. Appendix E REO (`2026-10-13`)** date discrepancy.

### P1 — Architectural, Methodological & Citation Alignment
- [ ] Align **relay count (2-Ch)**, **PZEM count (1)**, **ST7789 LCD / LLC / Fuse**, **local vs. Tier 2 Cloud trip**, **ERD Fig. 3.3**, and **Schematic B.2** (with EE sign-off).
- [ ] Change **MERALCO** to **ZAMCELCO** (or justify national benchmark) and reconcile 1-month bill vs. scenario testing.
- [ ] Reconcile **$N = 3$ vs. $N = 1$ technical evaluators** and remove `maintainability` from Ch. 3.6.1.
- [ ] Re-typeset all **7 corrupted mathematical equations** (Ch. 3.8.1, 3.8.2, 3.10, 4.4.1).
- [ ] Fix **References**: add `Qais et al.`, `Brooke (1996)`, `Bangor et al. (2008)`; convert Ch. 4.2 to IEEE `[#]`; remove misplaced `[24],[25]` and uncited `[38],[48]`.

### P2 — Structural, Visual & Editorial Polish
- [ ] Fix Title Page duplicate header, outdated ICS logo, and trailing period; add Approval Sheet & List of Abbreviations.
- [ ] Renumber all Chapter 4 sections (`4.3` gap, `4.7/4.8` jump) and all tables sequentially (`Table 4.1`–`Table 4.28`); rebuild TOC, List of Tables, and List of Figures.
- [ ] Apply all verbatim grammar/typo fixes in Part 5 (especially deleting the qualitative `"transcripts / thematic identification"` sentence in Ethical Consideration and AI-sounding phrases in Ch. 4).
- [ ] Clean up Appendices: retake D.8 screenshot (remove markdown leak), fix `Cleara[img]nce` heading, remove CamScanner watermarks and Appendix C margin line numbers.
