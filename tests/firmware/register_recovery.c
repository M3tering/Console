#include "../../firmware/register_recovery.h"
#include <assert.h>
#include <openssl/evp.h>
#include <stdio.h>

static int verify(const uint8_t *signature, const uint8_t *message,
                  size_t length, const uint8_t *key)
{
    EVP_PKEY *pk = EVP_PKEY_new_raw_public_key(EVP_PKEY_ED25519, NULL, key, 32);
    EVP_MD_CTX *ctx = EVP_MD_CTX_new();
    assert(pk && ctx && EVP_DigestVerifyInit(ctx, NULL, NULL, NULL, pk) == 1);
    int ok = EVP_DigestVerify(ctx, signature, 64, message, length);
    EVP_MD_CTX_free(ctx);
    EVP_PKEY_free(pk);
    return ok;
}

static uint64_t stored;
static unsigned writes;
static bool save(uint64_t total) { ++writes; stored = total; return true; }
static bool fail(uint64_t total) { (void)total; return false; }

int main(void)
{
    uint8_t key[32], packet[74] = {0}, request[73], requester[32];
    assert(fread(key, 1, 32, stdin) == 32);
    assert(fread(packet, 1, 73, stdin) == 73);
    assert(fread(requester, 1, 32, stdin) == 32);
    assert(fread(request, 1, 73, stdin) == 73);
    const uint64_t total = UINT64_C(0xfedcba9876543210);
    m3ter_register state = {0, true};
    assert(verify(request + 9, request, 9, requester) == 1);
    assert(!m3ter_recover(&state, 4, request, 73, requester, verify, save));
    assert(!m3ter_recover(&state, 4, packet, 73, requester, verify, save));
    assert(!m3ter_recover(&state, 2, packet, 73, key, verify, save));
    assert(!m3ter_recover(&state, 4, packet, 40, key, verify, save));
    assert(!m3ter_recover(&state, 4, packet, 74, key, verify, save));
    for (size_t i = 0; i < 73; ++i) {
        packet[i] ^= 1;
        assert(!m3ter_recover(&state, 4, packet, 73, key, verify, save));
        packet[i] ^= 1;
    }
    state.total_mwh = total + 1;
    assert(!m3ter_recover(&state, 4, packet, 73, key, verify, save));
    state.total_mwh = 123;
    assert(!m3ter_recover(&state, 4, packet, 73, key, verify, fail));
    assert(state.awaiting_recovery && state.total_mwh == 123 && !writes);
    assert(m3ter_recover(&state, 4, packet, 73, key, verify, save));
    assert(!state.awaiting_recovery && state.total_mwh == total && stored == total);
    assert(!m3ter_recover(&state, 4, packet, 73, key, verify, save));
    assert(writes == 1);
    puts("Meter recovery checks passed");
}
