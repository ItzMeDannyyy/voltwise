chore(docs): organize project documents into docs/ and configure graphify

### Added
- [Graphify] Configured Graphify rules in `CLAUDE.md` and `.gitattributes` merge driver for codebase knowledge graph navigation
- [GitIgnore] Added `graphify-out/` and `GEMINI.md` to `.gitignore`

### Changed
- [Docs] Relocated root PDFs (`CapstoneProject_2_MidtermReport.pdf`, `VoltWise_System_Feature_Audit_Checklist.pdf`, `VoltWise_Research_Proposal33.pdf`), Word documents (`FINALIZED QUESTOINS.docx`, `FINALIZED QUESTOINS_backup.docx`, `VoltWise_Research_Proposal.docx`), and `nilm_k_means_training_disaggregation_guide.md` into `docs/`

### Testing & Verification
- Verified TypeScript compilation (`npx tsc --noEmit`) and Jest ESM unit tests (`npm test`) in `backend/`
- Built and verified whole-repo knowledge graph (`2,046` nodes, `4,596` edges, `106` communities, `83.9x` query token reduction)
