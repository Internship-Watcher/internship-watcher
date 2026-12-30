from datetime import datetime, timezone


def jobright_rows(count, *, title="Intern", date=None):
    date = date or datetime.now(timezone.utc).strftime("%b %d")
    return [
        f"| **[Acme](https://acme.test)** | **[{title}](https://jobright.ai/jobs/info/{i:024x})** | "
        f"Remote | x | {date} |" for i in range(count)
    ]


def jobright_readme(rows, *, end=True):
    lines = ["| Company | Job Title | Location | Link | Date |", "| --- | --- | --- | --- | --- |", *rows]
    if end:
        lines.append("<!-- TABLE_END -->")
    return "\n".join(lines)
