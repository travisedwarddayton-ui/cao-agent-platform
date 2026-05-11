#!/bin/bash
# Emergency rollback for CAO Agent Platform.
# Usage:
#   ./scripts/rollback-cao.sh                    # rollback to previous revision
#   ./scripts/rollback-cao.sh <revision-name>    # rollback to a specific revision
#
# After running, verify with:
#   gcloud run services describe cao-agent-platform --region=us-east4 --project=spring-iris-316216 \
#     --format='value(status.latestReadyRevisionName,status.traffic[0].revisionName)'

set -e

PROJECT=spring-iris-316216
SERVICE=cao-agent-platform
REGION=us-east4

if [ -n "$1" ]; then
  TARGET="$1"
else
  # Default: take the second-most-recent ready revision (i.e., the one before current).
  TARGET=$(gcloud run revisions list \
    --service="$SERVICE" --region="$REGION" --project="$PROJECT" \
    --format="value(metadata.name)" --sort-by="~metadata.creationTimestamp" \
    --limit=2 | tail -n 1)
fi

if [ -z "$TARGET" ]; then
  echo "Could not determine rollback target. Pass a revision name explicitly."
  exit 1
fi

echo "Rolling traffic 100% to: $TARGET"
gcloud run services update-traffic "$SERVICE" \
  --to-revisions="$TARGET=100" \
  --region="$REGION" \
  --project="$PROJECT" \
  --quiet

echo
echo "Done. Current routing:"
gcloud run services describe "$SERVICE" --region="$REGION" --project="$PROJECT" \
  --format='value(status.traffic[].revisionName,status.traffic[].percent)'
