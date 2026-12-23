#!/usr/bin/env bash
# Publish a branch to the GitHub mirror as a single squashed commit.
#
# Bash port of scripts/publish-github.ps1 (same behaviour, same refs), used by
# the [unix] publish-gh* recipes. Keep the two in step.
#
# GitHub is a published-release mirror, not a working remote. `origin`
# (shiftcloud) keeps the real per-commit history; GitHub only ever receives one
# squashed commit per publish. The squash is built with plumbing
# (`git commit-tree` on the source branch's tree), so nothing is checked out.
# What GitHub has seen per branch is tracked in refs/github-mirror/<branch>.
#
# Usage:
#   publish-github.sh status
#   publish-github.sh preview [branch]
#   publish-github.sh publish <message> [branch]
#   publish-github.sh reset   [branch] [message]
#
# Environment: REMOTE (default: github)

set -euo pipefail

REMOTE="${REMOTE:-github}"

die() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
yellow() { printf '\033[33m%s\033[0m\n' "$*"; }

# Full SHA of a rev, or empty when it does not exist.
resolve_rev() { git rev-parse --verify --quiet "$1" 2>/dev/null || true; }
# Tree SHA of a rev, or empty.
resolve_tree() { git rev-parse --verify --quiet "$1^{tree}" 2>/dev/null || true; }
mirror_ref() { printf 'refs/github-mirror/%s' "$1"; }

assert_remote() {
    git remote get-url "$REMOTE" >/dev/null 2>&1 \
        || die "No git remote named '$REMOTE'. Configure it, or set REMOTE=<name>."
}

cmd_status() {
    assert_remote
    git fetch "$REMOTE" --quiet

    local refs
    refs=$(git for-each-ref --format='%(refname)' refs/github-mirror/)
    if [[ -z "$refs" ]]; then
        echo "No branches published to $REMOTE yet."
        return
    fi

    printf '%-30s %-10s %s\n' Branch Published State
    printf '%-30s %-10s %s\n' ------ --------- -----
    local ref name published_tree local_tree state remote_sha mirror_sha
    while IFS= read -r ref; do
        [[ -n "$ref" ]] || continue
        name=${ref#refs/github-mirror/}
        published_tree=$(resolve_tree "$ref")
        local_tree=$(resolve_tree "refs/heads/$name")
        if [[ -z "$local_tree" ]]; then
            state='local branch gone'
        elif [[ "$local_tree" == "$published_tree" ]]; then
            state='up to date'
        else
            state='changes pending'
        fi
        # Flag drift: someone pushed to the remote branch outside this script.
        remote_sha=$(resolve_rev "refs/remotes/$REMOTE/$name")
        mirror_sha=$(resolve_rev "$ref")
        if [[ -n "$remote_sha" && "$remote_sha" != "$mirror_sha" ]]; then
            state='REMOTE MOVED'
        fi
        printf '%-30s %-10s %s\n' "$name" "${mirror_sha:0:7}" "$state"
    done <<<"$refs"
}

# Sets globals SRC_SHA, SRC_TREE, MIRROR_REF for $1.
resolve_branch() {
    local branch=$1
    SRC_SHA=$(resolve_rev "refs/heads/$branch")
    [[ -n "$SRC_SHA" ]] || die "No such branch: $branch"
    SRC_TREE=$(resolve_tree "refs/heads/$branch")
    MIRROR_REF=$(mirror_ref "$branch")
}

cmd_preview() {
    local branch=${1:-main}
    assert_remote
    resolve_branch "$branch"

    local base
    base=$(resolve_rev "$MIRROR_REF")
    [[ -n "$base" ]] || base=$(resolve_rev "refs/remotes/$REMOTE/$branch")

    if [[ -z "$base" ]]; then
        echo "$REMOTE/$branch does not exist yet -- the first publish would create it with the entire tree of $branch."
        return
    fi
    if [[ "$(resolve_tree "$base")" == "$SRC_TREE" ]]; then
        echo "Nothing to publish: $REMOTE/$branch already has this exact tree."
        return
    fi

    printf 'Files that would change on %s/%s:\n\n' "$REMOTE" "$branch"
    git --no-pager diff --stat "$base" "$SRC_SHA"
}

cmd_reset() {
    local branch=${1:-main}
    local message=${2:-"Import $branch"}
    assert_remote
    resolve_branch "$branch"

    local remote_sha commit
    remote_sha=$(resolve_rev "refs/remotes/$REMOTE/$branch")
    if [[ -n "$remote_sha" ]]; then
        yellow "This will FORCE-PUSH over $REMOTE/$branch (currently ${remote_sha:0:7}), discarding that branch's published history on GitHub."
    fi

    # Parentless: a fresh root commit, no ancestry back to the old history.
    commit=$(git commit-tree "$SRC_TREE" -m "$message") || die 'commit-tree failed'
    git push "$REMOTE" --force "$commit:refs/heads/$branch" || die 'Force-push failed.'
    git update-ref "$MIRROR_REF" "$commit"
    green "Reset $REMOTE/$branch to a single root commit ${commit:0:7}."
}

cmd_publish() {
    local message=${1:-}
    local branch=${2:-main}
    [[ -n "$message" ]] || die 'A commit message is required.'
    assert_remote
    resolve_branch "$branch"

    git fetch "$REMOTE" --quiet

    local base remote_sha commit
    base=$(resolve_rev "$MIRROR_REF")
    remote_sha=$(resolve_rev "refs/remotes/$REMOTE/$branch")

    # First publish of a branch that already exists remotely: parent onto the
    # existing tip so the push fast-forwards and the old history stays below it.
    [[ -n "$base" ]] || base=$remote_sha

    # First publish of a branch that is new to the remote: parent onto the
    # remote's main, so a PR against main diffs only this branch's changes.
    if [[ -z "$base" && "$branch" != main ]]; then
        base=$(resolve_rev "refs/remotes/$REMOTE/main")
    fi

    # Refuse to clobber work pushed outside this script.
    if [[ -n "$remote_sha" && -n "$base" && "$remote_sha" != "$base" ]]; then
        die "$REMOTE/$branch (${remote_sha:0:7}) has moved since the last publish (${base:0:7}). Reconcile before publishing, or use reset to overwrite it."
    fi

    if [[ -n "$base" && "$(resolve_tree "$base")" == "$SRC_TREE" ]]; then
        echo "Nothing to publish: $REMOTE/$branch already has this exact tree."
        return
    fi

    if [[ -n "$base" ]]; then
        commit=$(git commit-tree "$SRC_TREE" -p "$base" -m "$message") || die 'commit-tree failed'
    else
        commit=$(git commit-tree "$SRC_TREE" -m "$message") || die 'commit-tree failed'
    fi

    # Push first, record second: a failed push must not advance the mirror ref,
    # or the next publish would build on a commit GitHub never received.
    git push "$REMOTE" "$commit:refs/heads/$branch" \
        || die 'Push failed -- mirror ref not advanced, nothing recorded.'
    git update-ref "$MIRROR_REF" "$commit"
    green "Published ${commit:0:7} to $REMOTE/$branch as a single commit."
}

case "${1:-}" in
    status)  shift; cmd_status "$@" ;;
    preview) shift; cmd_preview "$@" ;;
    publish) shift; cmd_publish "$@" ;;
    reset)   shift; cmd_reset "$@" ;;
    *) die "Usage: $0 {status | preview [branch] | publish <message> [branch] | reset [branch] [message]}" ;;
esac
