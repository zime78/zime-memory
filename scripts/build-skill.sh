#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
source_dir="$root/.agents/skills/zime-memory"

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

case "$#" in
  0)
    target="$root/dist/skills/zime-memory"
    mkdir -p -- "$target"
    ;;
  2)
    [[ "$1" == install && -n "$2" ]] || fail '사용법: ./zime-memory skill install <스킬 폴더>'
    if [[ -f "$root/.zime-memory.env" ]]; then
      mode=docker
    elif [[ -x "$root/dist/cli/main.js" ]]; then
      mode=remote
    else
      fail '먼저 ./zime-memory up 또는 npm run build를 실행하세요.'
    fi
    [[ "$root" != *$'\n'* ]] || fail '설치 폴더 경로에는 줄바꿈을 사용할 수 없습니다.'

    target="${2%/}"
    name="$(basename -- "$target")"
    [[ -n "$name" && "$name" != . && "$name" != .. ]] || fail '스킬 폴더 경로를 지정하세요.'
    parent="$(dirname -- "$target")"
    mkdir -p -- "$parent"
    target="$(cd -- "$parent" && pwd -P)/$name"
    binding="$target/.zime-memory-install"
    if mkdir -- "$target" 2>/dev/null; then
      printf '%s\n' '/.zime-memory-install' > "$target/.gitignore"
      printf '%s\n' "$mode" "$root" > "$binding"
    elif [[ -L "$target" || -L "$binding" || ! -f "$binding" || \
      "$(< "$binding")" != "$mode"$'\n'"$root" ]]; then
      fail "기존 폴더를 덮어쓸 수 없습니다. 새 스킬 폴더를 지정하세요. ($target)"
    fi
    ;;
  *) fail '사용법: ./zime-memory skill install <스킬 폴더>' ;;
esac

[[ ! -L "$target" && ! -L "$target/scripts" && ! -d "$target/SKILL.md" && \
  ! -d "$target/scripts/zime-memory" ]] || fail "스킬을 설치할 수 없는 경로입니다. ($target)"
mkdir -p -- "$target/scripts"

staged="$(mktemp -d "$target/.skill-build.XXXXXXXX")"
trap 'rm -f -- "$staged/SKILL.md" "$staged/zime-memory"; rmdir -- "$staged"' EXIT
install -m 644 "$source_dir/SKILL.md" "$staged/SKILL.md"
install -m 755 "$source_dir/scripts/zime-memory" "$staged/zime-memory"
mv -f -- "$staged/zime-memory" "$target/scripts/zime-memory"
mv -f -- "$staged/SKILL.md" "$target/SKILL.md"

if [[ "$#" -ne 0 ]]; then
  printf '%s\n' "$target/SKILL.md"
fi
