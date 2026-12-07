# Spec 135 slice 1 Storybook evidence

All four captures are 1280 × 800. Both appointment stories use the real `ConsumptionConfirmDialog` with the same synthetic booking and supplies. Both movement stories use the `StockCheckpointHistory` panel rendered by the Hub stock detail page.

The capture source is `7d5bc3656d7e0561dabfa89f217e23109a52c058` on lifecycle base `d88372527e3a6a6e84730bfda2f85cfa65c1d847`. The rebased dialog puts initial keyboard focus on Cancel in both images. The movement pair reproduced the previous bytes exactly.

| Surface                 | Switched off                                            | With a covering checkpoint                                                                                  |
| ----------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Appointment consumption | ![Dysport and syringe have quantity inputs](before.png) | ![Only the syringe has an input. Dysport shows the count time and says it will not deduct stock](after.png) |
| Stock movement          | ![No skip section](movement-before.png)                 | ![No-stock-movement section names Dysport, warehouse, signed quantity and count](movement-after.png)        |

Tab and real Enter opened the dialog and confirmed it in both stories. Each Enter had `isTrusted: true` in a visible document. Confirmation included both positive lines. With the checkpoint on, it also identified Dysport as already covered. The mocked fetch captures what the dialog sends. The embedded PostgreSQL tests independently prove that the writer records a skip and posts only the uncovered supply.

To reproduce, build Storybook with `bun run build-storybook -- --output-dir storybook-static`, then serve that directory over loopback on port 17535. Run the capture recipe in the dedicated headless browser from the Hub checkout.

```sh
BU_NAME=minion-135-proof BU_CDP_URL=http://127.0.0.1:9223 \
CHECKPOINT_PROOF_DIR="$PWD/docs/verification/spec-135-slice-1" \
browser-harness < docs/verification/spec-135-slice-1/capture.py
```

[Evidence JSON](evidence.json) contains the key events, recorded payloads, image dimensions and hashes. No Hub backend or database is used by the story.
