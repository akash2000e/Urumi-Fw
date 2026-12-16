// bedlevel.cpp — bed-leveling module node type: a BLTouch probe on the v7 board.
//
// Two jobs:
//   • drive the BLTouch (stow / deploy / self-test / alarm reset) with its 50 Hz
//     servo-pulse protocol, on CMD_BLTOUCH, and
//   • be the tool-height probe's contact (docs/tool_probe.md): bound to a stream
//     slot by CMD_ENGAGE, it answers each poll from the RX ISR through
//     rs485/probe_slot.h, exactly as the vacuum's NC switch does. The Pico's
//     probe session therefore runs unchanged with this node in the vacuum's
//     place.
//
// The RX ISR is rs485/isr_generic.cpp; pins come from
// board/avr128db32/bedlevel/bedlevel.h.
#include <Arduino.h>
#include <Servo.h>
#include "board.h"
#include "bedlevel/bedlevel.h"
#include "common.h"
#include "node_hooks.h"
#include "probe_contact.h"

#ifdef NODE_TYPE
static_assert(NODE_TYPE == NODE_TYPE_BED_LEVEL,
              "bedlevel.cpp compiled with a non-bed-level -DNODE_TYPE");
#endif
#ifndef NODE_HAS_PROBE_REPLY
#error "the bed-level type needs -DNODE_HAS_PROBE_REPLY (app_bedlevel sets it)"
#endif

// ─── Hooks: identity ────────────────────────────────────────────────────────
uint8_t node_type(void) { return NODE_TYPE_BED_LEVEL; }

// ─── Probe stream slot (read by the RX ISR, rs485/probe_slot.h) ─────────────
volatile uint8_t probeSlot     = 0xFF;   // SLOT_NONE
volatile uint8_t probeStepMask = 0;
volatile uint8_t probeDirMask  = 0;

// ─── BLTouch ────────────────────────────────────────────────────────────────
// Pulse widths from the BLTouch manual (and the module docs).
static const uint16_t BLT_PULSE_US[] = {
    1475,   // BLTOUCH_STOW
     650,   // BLTOUCH_DEPLOY
    1780,   // BLTOUCH_SELFTEST
    2190,   // BLTOUCH_RESET
};
// How long the pin takes to settle after a command. Until then the probe is not
// armed and polls read "triggered", so a descent cannot start early.
static const uint16_t BLT_SETTLE_MS[] = { 750, 750, 0, 500 };

static Servo    blt;
static uint8_t  bltState    = BLTOUCH_STOW;  // last command sent
static bool     bltBusy     = false;
static uint32_t bltBusyFrom = 0;

// Latched trigger: set by the sense pin's rising edge, cleared when a deploy
// settles. Never cleared by an engage -- a probe already pushed up must not be
// read as "keep going" just because a session started.
volatile uint8_t bltTriggered = 1;
// Deployed and settled. probe_contact_closed() is armed && !triggered, so a
// stowed, moving or alarmed probe always reads "stop".
volatile uint8_t bltArmed     = 0;

ISR(HAL_BLTOUCH_SENSE_vect) {
    uint8_t f = HAL_BLTOUCH_SENSE_PORT.INTFLAGS;
    HAL_BLTOUCH_SENSE_PORT.INTFLAGS = f;
    if (f & HAL_BLTOUCH_SENSE_bm) bltTriggered = 1;
}

static void bltCommand(uint8_t action) {
    bltArmed = 0;
    if (action == BLTOUCH_DEPLOY) bltTriggered = 1;   // re-armed on settle
    bltState    = action;
    bltBusy     = true;
    bltBusyFrom = millis();
    blt.writeMicroseconds(BLT_PULSE_US[action]);
}

// ─── Hooks: setup ───────────────────────────────────────────────────────────
void node_setup(void) {
    pinMode(HAL_BEDLEVEL_LED_TRIG, OUTPUT);
    digitalWrite(HAL_BEDLEVEL_LED_TRIG, LOW);

    // Pull-up, so an unplugged probe reads HIGH = triggered = stop.
    pinMode(HAL_BLTOUCH_SENSE_PIN, INPUT_PULLUP);
    HAL_BLTOUCH_SENSE_CTRL = PORT_PULLUPEN_bm | PORT_ISC_RISING_gc;

    blt.attach(HAL_BLTOUCH_SERVO_PIN);
    bltCommand(BLTOUCH_STOW);                // a reset may have left it down
}

// ─── Hooks: CMD_ENABLE / CMD_DISABLE effect ─────────────────────────────────
// Enable arms nothing: deploy is explicit (CMD_BLTOUCH). Disable stows, so the
// one generic safe-off leaves no pin hanging under a moving head.
void node_set_enabled(bool on) {
    if (!on) bltCommand(BLTOUCH_STOW);
}

// Disable already stowed; drop the probe slot.
void node_release(void) {
    probeStepMask = 0;
    probeDirMask  = 0;
    probeSlot     = 0xFF;
}

// ─── Hooks: per-loop tick ───────────────────────────────────────────────────
void node_loop(void) {
    if (bltBusy && (uint32_t)(millis() - bltBusyFrom) >= BLT_SETTLE_MS[bltState]) {
        bltBusy = false;
        if (bltState == BLTOUCH_DEPLOY) {
            // The pin is down. A level still HIGH here is the alarm (or no
            // probe), so stay triggered rather than arm.
            uint8_t s = SREG; cli();
            bltTriggered = digitalReadFast(HAL_BLTOUCH_SENSE_PIN) ? 1 : 0;
            bltArmed     = 1;
            SREG = s;
        }
    }
    digitalWrite(HAL_BEDLEVEL_LED_TRIG, bltTriggered ? HIGH : LOW);
}

// Type-specific status tail:
//   [0] last BLTouch command (BLTOUCH_*)
//   [1] trigger latch (1 = triggered)
//   [2] stream slot (0xFF = none) -- same offset as the vacuum's, so
//       nodeStatusSlot() on the Pico reads both alike
//   [3] bit0 sense pin now, bit1 settling, bit2 armed
uint8_t node_status(uint8_t* buf) {
    buf[0] = bltState;
    buf[1] = bltTriggered;
    buf[2] = probeSlot;
    buf[3] = (digitalReadFast(HAL_BLTOUCH_SENSE_PIN) ? 0x01 : 0)
           | (bltBusy  ? 0x02 : 0)
           | (bltArmed ? 0x04 : 0);
    return 4;
}

// ─── Hooks: type-specific commands ──────────────────────────────────────────
// Reply convention (see dispatch.cpp): reply[] = [id][cmd][payloadLen][payload…];
// replyLen counts through the trailing CRC slot, which the core fills in.
static void replyStatus(uint8_t cmd, uint8_t* reply, uint8_t* replyLen) {
    reply[0] = g_nodeId;
    reply[1] = cmd;
    uint8_t n = buildNodeStatus(&reply[3]);
    reply[2]  = n;
    *replyLen = 3 + n + 1;
}

bool node_handle_command(const uint8_t* pkt, uint8_t len,
                         uint8_t* reply, uint8_t* replyLen) {
    switch (pkt[1]) {
        case CMD_BLTOUCH: {
            // [dest][cmd][len=1][action][crc] → status payload
            if (len < 5) return false;
            if (pkt[3] > BLTOUCH_RESET) {
                node_reply_nak(CMD_BLTOUCH, NAK_BAD_ARG, reply, replyLen);
                return true;
            }
            bltCommand(pkt[3]);
            replyStatus(CMD_BLTOUCH, reply, replyLen);
            return true;
        }
        case CMD_ENGAGE: {
            // payload [slot]: 0..3 bind to that stream slot, 0xFF = disengage.
            // As the vacuum's (vacuum.cpp): "answer polls here", not "step here".
            if (len < 5) return false;
            uint8_t s = pkt[3];
            if (s == 0xFF) {
                probeStepMask = 0;
                probeDirMask  = 0;
            } else if (s < 4) {
                probeStepMask = 1 << (s * 2);
                probeDirMask  = 1 << (s * 2 + 1);
            } else {
                return false;
            }
            probeSlot = s;
            replyStatus(CMD_ENGAGE, reply, replyLen);
            return true;
        }
        case CMD_SWITCH_GET: {
            // [dest][cmd][len=0][crc] → [id][cmd][1][level][crc]
            // 0 = armed and not triggered ("closed"), 1 = stop ("open").
            reply[0] = g_nodeId; reply[1] = CMD_SWITCH_GET; reply[2] = 1;
            reply[3] = probe_contact_closed() ? 0 : 1;
            *replyLen = 5;
            return true;
        }
        default:
            return false;
    }
}
