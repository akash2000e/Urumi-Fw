// isr_generic.cpp — the RX ISR for every type but the stepper.
//
// Frames command bytes into cmdQueue and ignores stream bytes. The stepper has
// its own ISR (types/stepper/stepper.cpp); a build with both defines the vector
// twice and fails to link.
#include <Arduino.h>
#include "board.h"
#include "rs485/frame.h"

// A node built for probing (the vacuum's switch, the bed-level BLTouch) answers
// stream bytes here rather than in loop(), where the type's own work would sit
// in the reply's path.
#ifdef NODE_HAS_PROBE_REPLY
#include "rs485/probe_slot.h"
#endif

ISR(HAL_USART_RXC_vect) {
    uint8_t status = HAL_USART_INST.RXDATAH;
    uint8_t b      = HAL_USART_INST.RXDATAL;
    if (frame_rx_reject(status)) return;

    if (status & 0x01) {            // 9th bit = 1 → command frame
        frame_command_byte(b);
        return;
    }
    frame_stream_reset();           // 9th bit = 0 → stream byte
#ifdef NODE_HAS_PROBE_REPLY
    probe_stream_byte(b);           // … answered, if it is addressed to our slot
#else
    (void)b;                        // … otherwise ignored
#endif
}
