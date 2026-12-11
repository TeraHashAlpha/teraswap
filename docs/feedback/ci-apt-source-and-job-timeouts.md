# ci/apt-source-and-job-timeouts

CI only: no job should fail or hang on an apt source it does not need.

- [ ] 1. Remove the unused apt source before every step that runs apt
- [ ] 2. Bounded waits on apt
- [ ] 3. `timeout-minutes` on every job
- [ ] 4. Guard test (red on origin/main first)
- [ ] agent-verify on the last code commit, Node 22
