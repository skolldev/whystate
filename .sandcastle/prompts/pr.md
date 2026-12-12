Write the pull request for branch `{{BRANCH}}`, for ticket #{{NUMBER}}.{{UPDATE}}

Use the `pr` skill for the body. Add a final section `## Assumptions`. Build it from the `Assumptions:` sections in the commit bodies of `git log origin/main..HEAD`, not from memory: those commits may come from earlier sessions. Merge similar lines and drop ones a later commit overrides. If there are none, write "None". Don't add `Closes` lines or links to the retro; the orchestrator adds them. Don't push or call `gh`.

Print the result as the last thing you output, as JSON inside `<pr>` tags:

<pr>{"title": "the PR title", "body": "the PR body in Markdown"}</pr>
