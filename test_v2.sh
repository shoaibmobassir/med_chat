#!/bin/bash
# MedChat v2 — Conversational Flow Test (Priya-like scenario)
API="http://localhost:3002/api/chat"
MEMORY=""
HISTORY="[]"

GREEN='\033[0;32m'
CYAN='\033[0;36m'
YELLOW='\033[1;33m'
NC='\033[0m'

extract_response() {
  echo "$1" | grep '"type":"content"' | sed 's/data: //g' | python3 -c "
import sys, json
c = ''
for l in sys.stdin:
    l = l.strip()
    if not l: continue
    try: c += json.loads(l).get('content','')
    except: pass
print(c[:600])
" 2>/dev/null
}

extract_memory() {
  echo "$1" | grep '"type":"memory"' | tail -1 | sed 's/data: //' | python3 -c "
import sys, json
try:
    d = json.loads(sys.stdin.read())['data']
    print(json.dumps(d))
except: print('{}')
" 2>/dev/null
}

extract_report() {
  echo "$1" | grep '"type":"report"' | tail -1 | sed 's/data: //' | python3 -c "
import sys, json
try:
    d = json.loads(sys.stdin.read())['data']
    print(d.get('report','')[:800])
except: print('')
" 2>/dev/null
}

send_msg() {
  local TURN="$1"
  local MSG="$2"

  echo -e "\n${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
  echo -e "${YELLOW}Turn $TURN — Patient:${NC} $MSG"

  RESPONSE=$(curl -s -X POST "$API" \
    -H "Content-Type: application/json" \
    -d "{\"message\": \"$MSG\", \"conversationHistory\": $HISTORY, \"memory\": $MEMORY}" \
    --max-time 120 2>&1)

  CONTENT=$(extract_response "$RESPONSE")
  NEW_MEMORY=$(extract_memory "$RESPONSE")
  REPORT_TEXT=$(extract_report "$RESPONSE")

  echo -e "${GREEN}MedChat:${NC} $CONTENT"

  # Update memory
  if [ -n "$NEW_MEMORY" ] && [ "$NEW_MEMORY" != "{}" ]; then
    MEMORY="$NEW_MEMORY"
    # Show key memory stats
    COMPLETENESS=$(echo "$NEW_MEMORY" | python3 -c "import sys,json; d=json.loads(sys.stdin.read()); print(round(d.get('informationCompleteness',0)*100))" 2>/dev/null)
    SYMPTOMS=$(echo "$NEW_MEMORY" | python3 -c "import sys,json; d=json.loads(sys.stdin.read()); print(', '.join([s['name'] for s in d.get('symptoms',[])]))" 2>/dev/null)
    REPORT_READY=$(echo "$NEW_MEMORY" | python3 -c "import sys,json; d=json.loads(sys.stdin.read()); print(d.get('reportReady', False))" 2>/dev/null)
    echo -e "  📊 Memory: completeness=${COMPLETENESS}% symptoms=[${SYMPTOMS}] reportReady=${REPORT_READY}"
  fi

  if [ -n "$REPORT_TEXT" ]; then
    echo -e "\n${GREEN}📋 REPORT GENERATED:${NC}"
    echo "$REPORT_TEXT"
  fi

  # Update history
  HISTORY=$(python3 -c "
import json, sys
h = json.loads('''$HISTORY''')
h.append({'role': 'user', 'content': '''$MSG'''})
h.append({'role': 'assistant', 'content': '''${CONTENT:0:300}'''})
print(json.dumps(h[-12:]))
" 2>/dev/null)
}

echo -e "${CYAN}╔══════════════════════════════════════════╗${NC}"
echo -e "${CYAN}║   MedChat v2 — Priya Scenario Test       ║${NC}"
echo -e "${CYAN}╚══════════════════════════════════════════╝${NC}"

# Turn 1: Initial contact
send_msg 1 "Hi, I have been feeling very tired for the past few months, even after sleeping 8 hours"

# Turn 2: Follow-up on pattern
send_msg 2 "It is pretty constant, especially in the afternoons"

# Turn 3: Other symptoms
send_msg 3 "Actually yes, I have gained about 5kg in the last 6 months without changing my diet much"

# Turn 4: Menstrual cycle + medications
send_msg 4 "My periods have become irregular, they used to be every 28 days but now they are anywhere from 35 to 45 days. I am not taking any medications"

# Turn 5: Family history
send_msg 5 "My mom has hypothyroidism. No other conditions in the family that I know of"

# Turn 6: Lifestyle
send_msg 6 "I am 28 years old, female. I work a desk job, my sleep is ok but I feel cold all the time and my skin has been quite dry lately"

echo -e "\n${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${CYAN}Test complete!${NC}"
