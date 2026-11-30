# Goals G01: chat lifecycle

Run the reviewed desktop driver in a fresh disposable profile. The real model inside MicroClaw must create, read, rename, complete and delete the same personal Todo through chat.

All user actions go through visible UI. Do not directly invoke Todo mutations, write the store, or simulate tool results. Read-only store/history observations and catalog provenance support the independent verifier. Preserve every step's evidence, including failures; never replace a failed trial with a successful rerun.

Requires a packaged build containing `microclaw-todos` and the existing external model configuration. No connector credentials or real personal todos are used. Actual shutdown must be verified; uncertain or forced cleanup is a failure.
