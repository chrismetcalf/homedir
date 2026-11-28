// The firmware version. Committed, unlike secrets.h, because it is not a
// secret and a bump that git cannot see is a bump nobody can review.
//
// Bump this, then deploy with:
//   tools/tmarchy-dashboard-flash --publish-only     (over the air)
//   tools/tmarchy-dashboard-flash                    (over USB, via cardy)
//
// The device compares this against the server's X-Latest-FW and pulls
// /firmware/cyd.bin when they differ, so the two must move together --
// which is why the flash tool writes <image>.version from THIS file.
#define FW_VERSION "0.1.3"
