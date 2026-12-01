#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Match credential prefixes, not the suffix of identifiers such as task-bearing.
# Punctuation/quotes/whitespace still permit a credential match; identifier
# letters/digits/underscore before the prefix do not begin a credential token.
pattern="((?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{16,}|cr_[a-f0-9]{32,}|api[_-]?key\\s*[:=]\\s*['\\\"]?(?!(?:os\\.environ|process\\.env|\\$\\{|[A-Z_]))[A-Za-z0-9_-]{16,})"

scan_roots=("$repo_dir")
# Platform sources are included inside the repository scan root.

matches=()
while IFS= read -r match; do matches+=("$match"); done < <(
  rg -l --hidden \
    --glob '!**/.git/**' \
    --glob '!**/node_modules/**' \
    --glob '!pnpm-lock.yaml' \
    --glob '!scripts/check_secrets.sh' \
    --pcre2 \
    --regexp "$pattern" \
    "${scan_roots[@]}" || true
)

if [[ -n ${matches[0]:-} ]]; then
  echo "Potential plaintext credentials detected in:" >&2
  printf '  %s\n' "${matches[@]#"$repo_dir"/}" >&2
  echo "Revoke exposed credentials and replace committed values with credential references." >&2
  exit 1
fi

echo "No plaintext credentials detected in the working tree."
