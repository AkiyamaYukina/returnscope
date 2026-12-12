/* FastHenry 在 Windows/MSVC 下缺的几个 POSIX 函数：sbrk 只用于统计内存，返回固定地址即可 */
#include <stdlib.h>
#include <string.h>
#include <float.h>
static char brk_dummy[16];
char *sbrk(int incr) { (void)incr; return brk_dummy; }
int strncasecmp(const char *a, const char *b, size_t n) { return _strnicmp(a, b, n); }
int gethostname(char *name, int len) { strncpy(name, "localhost", len); return 0; }
int finite(double x) { return _finite(x); }
