# Zytherion AI — Engineering & Design Workflow

Project rules for **Zytherion AI** (Zytherion Technologies).

## Combined Tooling Workflow (GRAVITAS + Unslop)

### Responsibilities

- **GRAVITAS (`gravitas`, `gravitas-highstakes`)**: Safety and engineering invariants, scope control, impact analysis, risk identification, regression awareness, security-sensitive review, and evidence-backed completion verification.
- **Unslop (`~/.gemini/config/skills/unslop/SKILL.md`)**: Visual design audits, UI/UX refinement, typography and spacing, responsive layout, accessibility improvements, component consistency, and removal of generic AI-generated UI patterns.

### Execution Order

- **Frontend / UI tasks**:
  1. **GRAVITAS**: Assess scope, affected files, impact, and engineering constraints before mutating.
  2. **Unslop**: Read `~/.gemini/config/skills/unslop/SKILL.md` and audit/refine UI quality against the Zytherion Design Context below.
  3. **GRAVITAS**: Verify that changes preserve application functionality, accessibility, and safety invariants.
  4. **Verification**: Run relevant checks/tests and report observed command output.
- **Backend, API, or infrastructure tasks (including Rust migration)**:
  1. Use **GRAVITAS** for engineering rigor, risk analysis, and verification.
  2. Do **not** invoke **Unslop** for backend-only changes; invoke it only when frontend/UI quality is directly involved.
  3. Validate functionality with actual tests and observed evidence.

## Zytherion Design Context (for Unslop Reviews)

Apply this brand system (also defined in `frontend/zytherion-theme.css`) when Unslop evaluates Zytherion interfaces:

- **Palette**:
  - Midnight Navy: `#080D19`
  - Deep Navy: `#101A2C`
  - Electric Blue: `#3478F6`
  - Neon Cyan: `#37D5F2`
  - Soft White: `#F5F7FC`
- **Design direction**: Premium futuristic minimalism, enterprise-ready, clear information hierarchy, intentional spacing, restrained gradients and glow, high readability, consistent components, responsive layouts, accessible interactions.
- **Brand tagline**: **Intelligence. Without Limits.**
