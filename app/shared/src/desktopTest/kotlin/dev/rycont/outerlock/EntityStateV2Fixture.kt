package dev.rycont.outerlock

fun main(args: Array<String>) {
    val wire = """[{"id":"org.example.android","kind":"Android","groups":[]},{"id":"site block example.invalid","kind":"Network","groups":["desktop"]},{"id":"vp","kind":"CLI","groups":["desktop"]}]"""
    val locked = checkNotNull(EntityStateClient.parse(wire))
    check(locked.locked && locked.ids(EntityKind.Android) == listOf("org.example.android"))
    check(locked.ids(EntityKind.CLI) == listOf("vp"))
    check(EntityStateClient.parse("[]")?.locked == false)
    for (bad in listOf("{}", "null", "[false]", "[] []", wire.replace("Android", "android"),
        wire.replace("\"id\":", "\"rate\":0,\"id\":"), wire.replace("example.invalid", "example.invalid\\nrule"))) {
        check(EntityStateClient.parse(bad) == null) { bad }
    }
    for (suffix in listOf("", "/status", "/lock", "/state", "/v2/state/", "/locked")) {
        check(EntityStateClient.readUrl("https://example.invalid$suffix") == "https://example.invalid/locked")
    }
    if (args.isNotEmpty()) check(EntityStateClient.parse(java.io.File(args[0]).readText()) != null)
    println("/locked parser: mixed, partial, empty, malformed and URL normalization passed")
}
