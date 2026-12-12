#!/bin/bash
# Turns a Maestro run's output into one annotation per failed flow, so the run page says which
# flow broke and why instead of a bare "exit code 1".
# Usage: annotate-failures.sh <maestro output file> <artifact name>
# Maestro prints a failed flow as "[Failed] <flow> (<time>) (<reason>)".

set -uo pipefail
log=$1
artifact=$2

# The time and the reason are read from the end, so a flow name may hold " (".
time='\([0-9hms. ]+\)'

found=0
while IFS= read -r line; do
  line=${line#*\[Failed\] }
  flow=$line
  reason=""
  if [[ $line =~ ^(.*)\ $time\ \((.*)\)$ ]]; then
    flow=${BASH_REMATCH[1]} reason=${BASH_REMATCH[2]}
  elif [[ $line =~ ^(.*)\ $time$ ]]; then
    flow=${BASH_REMATCH[1]}
  fi
  # "%" starts an escape in a workflow command's message; a newline would end it.
  flow=${flow//%/%25}
  reason=${reason//%/%25}
  echo "::error title=Maestro flow failed::${flow}${reason:+: $reason} (screens in the $artifact artifact)"
  found=1
  # Color codes and CR first: a terminal-style or CRLF log still matches.
done < <(sed -E $'s/\x1b\\[[0-9;]*m//g; s/\r$//' "$log" | grep -E '\[Failed\] ' | grep -v 'xcuitest\|XCUITest driver status')

if [ "$found" = 0 ]; then
  echo "::error title=Maestro run failed::No flow result in the output; see this step's log and the $artifact artifact."
fi
