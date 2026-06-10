# senior-review-plan-dependency-graph-3-execution-order-and-blockers

Dependency-aware implementation order from the senior-review execution plan.

## Ordered dependency chain

1. **Phase 1 — Release artifact integrity**
   - Must come before runtime validation and certification because untrusted packages cannot be certified.

2. **Phase 2 — Runtime bootstrap**
   - Must come before route hardening, dry-run certification, and adapter certification because route execution must be portable.

3. **Phase 3 — Enforcement policy**
   - Must come before mission-controller enforcement, validation v2, score enforcement, and report truth hardening.

4. **Phase 4 — Mission controller state machine**
   - Must come before dry-run certification, revision hardening, and replayability.

5. **Phase 5 — Route contract v2**
   - Must precede validation v2, evidence strength, report truth, and certification.

6. **Phase 6 — Validation result v2**
   - Must precede score enforcement, evidence strength, and certification.

7. **Phase 7 — Evidence strength**
   - Must precede report truth and certification.

8. **Phase 8 — Executable dry-run certification**
   - Must precede production-mode enforcement claims and replayability.

9. **Phase 9 — Context bundle enforcement**
   - Must precede prompt separation and corpus optimization.

10. **Phase 10 — Prompt contract separation**
   - Must precede prompt compression.

11. **Phase 11 — Validation suite decomposition**
   - May run after validation v2 and can parallelize with adapter certification.

12. **Phase 12 — Adapter certification**
   - Must precede architecture quality enforcement.

13. **Phase 13 — Score enforcement**
   - Must precede revision hardening and report truth.

14. **Phase 14 — Revision hardening**
   - Must precede replayability.

15. **Phase 15 — Report truth hardening**
   - Must precede final production certification.

16. **Phase 16 — Telemetry/replayability**
   - Must precede prompt corpus optimization.

17. **Phase 17 — Prompt corpus optimization**
   - Intentionally last.
