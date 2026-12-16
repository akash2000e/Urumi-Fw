// probe_contact.h — the bed-level module's answer to a probe poll
// (rs485/probe_slot.h). State lives in bedlevel.cpp.
#pragma once
#include <stdint.h>

// Set by the sense pin's rising edge, cleared when a deploy settles. Latched
// because the BLTouch's trigger pulse is shorter than a slow poll gap.
extern volatile uint8_t bltTriggered;
// Deployed and settled.
extern volatile uint8_t bltArmed;

// "Closed" = keep descending: only a deployed, settled, untriggered probe. The
// fail-safe encoding of §3.3 -- anything else reads "stop".
static inline bool probe_contact_closed(void) {
    return bltArmed && !bltTriggered;
}
