# Hoops Replay Guidelines

Before making changes, read [PROJECT.md](PROJECT.md) for the basketball model and its domain data
contract. Use [README.md](README.md) for local setup and verification. Update PROJECT.md only when
the basketball model or the domain interpretation of its source data changes or needs clarification.
Product features, presentation, user interaction, implementation details, and implementation status
do not belong in PROJECT.md.

Before investigating or changing replay heuristics, read the relevant sections of
[heuristic-learnings.md](scripts/docs/heuristic-learnings.md), including for choreography,
movement planning, formations, matchups, and interpretation of recorded events. After such work,
update the relevant sections when transferable insights emerge, an approach is rejected, or an
existing assessment changes. Follow that file's maintenance guidance and prefer regression tests
for reproducible failures. Unrelated UI, copy, or technical changes do not require an update.
