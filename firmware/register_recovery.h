#ifndef M3TER_REGISTER_RECOVERY_H
#define M3TER_REGISTER_RECOVERY_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Bind verify to ed25519_verify(signature, message, length, public_key).
 * The key must come from the meter's own provisioned identity. persist must
 * durably replace the absolute register and return true only on success.
 * Run on the same serialized path as energy accounting. */
typedef int (*m3ter_verify_fn)(const unsigned char *, const unsigned char *,
                               size_t, const unsigned char *);
typedef bool (*m3ter_persist_fn)(uint64_t total_mwh);

typedef struct {
    uint64_t total_mwh;
    bool awaiting_recovery;
} m3ter_register;

static inline bool m3ter_recover(m3ter_register *state, uint8_t port,
                                 const uint8_t *payload, size_t length,
                                 const uint8_t own_key[32],
                                 m3ter_verify_fn verify, m3ter_persist_fn persist)
{
    if (!state || !state->awaiting_recovery || port != 4 || !payload ||
        length != 73 || payload[0] != 0 || !own_key || !verify || !persist)
        return false;

    uint8_t provisioned = 0;
    for (size_t i = 0; i < 32; ++i) provisioned |= own_key[i];
    if (!provisioned || verify(payload + 9, payload, 9, own_key) != 1)
        return false;

    uint64_t total = 0;
    for (size_t i = 1; i <= 8; ++i) total = (total << 8) | payload[i];
    /* A signed zero is a request. Never accept it as a checkpoint. */
    if (!total || total < state->total_mwh || !persist(total))
        return false;

    state->total_mwh = total;
    state->awaiting_recovery = false;
    return true;
}

#endif
