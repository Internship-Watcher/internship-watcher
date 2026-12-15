Subject: Re: PR #29 review

Hi Avy,

I reviewed #29 and posted the review on the PR. The frontend looked good on localhost. There was one blocker: watch search drops matches when more than 100 arrive between checks. I fixed it, with a few small site and alert fixes, in a PR into your `frontend-redesign` branch, so merging that PR brings everything into #29. Everything else I found is labeled "Follow-up, not blocking" in the review, so none of it holds up the merge. Check the rollout order in HANDOFF.md before deploying, since I corrected it. Let me know if anything looks off.

Thanks,
Sai
