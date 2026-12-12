#!/bin/bash
# Turns a Maestro run's output into one annotation per failed flow, so the run page says which
# flow broke and why instead of a bare "exit code 1".
# Usage: annotate-failures.sh <maestro output file> <artifact name>
# Maestro prints a failed flow as "[Failed] <flow> (<time>) (<reason>)".

set -uo pipefail
log=$1
artifact=$2

found=0
while IFS= read -r line; do
  line=${line#*\[Failed\] }
  flow=${line%% (*}
  reason=""
  if [[ $line =~ \)\ \((.*)\)$ ]]; then reason=${BASH_REMATCH[1]}; fi
  # Annotation text ends at a newline; "%" and ":" in the title would break the command.
  flow=${flow//%/%25}
  reason=${reason//%/%25}
  echo "::error title=Maestro flow failed::${flow}${reason:+: $reason} (screens in the $artifact artifact)"
  found=1
done < <(grep -E '\[Failed\] ' "$log" | grep -v 'xcuitest\|XCUITest driver status')

if [ "$found" = 0 ]; then
  echo "::error title=Maestro run failed::No flow result in the output; see this step's log and the $artifact artifact."
fi
