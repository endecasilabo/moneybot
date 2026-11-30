"""Lint-only stand-in for the dbt_utils macros. dbt renders the real ones."""


def generate_surrogate_key(fields: list[str]) -> str:
    return "md5(concat(" + ", ".join(f"cast({f} as string)" for f in fields) + "))"
