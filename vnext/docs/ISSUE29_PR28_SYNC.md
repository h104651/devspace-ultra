# Issue #29 / PR #28 draft synchronization

Parents: PR #28 `bdec75125331829f26dd24a7740a4f6de7ece17f`; deployed main `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf` (PR #30). Baseline `983bce1afe10c996632320c9a45a5573fdb71090`.

All 19 hotfix paths imported; overlap reconciliation retains existing feature controls. Both parent patches were reconstructed byte-for-byte before integration. All four CI deployment dependencies retained. Production CLI host execution hold remains true. A single correlated heartbeat ACK handler records health and then processes cancellation with existing session/attempt/request checks; staged exchange callbacks reject pending policy errors. Added isolated ACK/cancellation regression. No production deployment, token, ACL, monitor installation, or main change. The merged candidate is unverified until compiler parity and full CI finish; keep Draft and do not enable new host execution features.
