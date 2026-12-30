package dev.rycont.outerlock

import kotlinx.serialization.json.*

data class LockedEntity(val id: String, val kind: EntityKind, val groups: List<String>)
enum class EntityKind { CLI, Android, DNS, Network }

data class EntityState(val entities: List<LockedEntity>) {
    val locked: Boolean get() = entities.isNotEmpty()
    fun ids(kind: EntityKind, group: String? = null): List<String> = entities
        .filter { it.kind == kind && (group == null || group in it.groups) }.map { it.id }

    fun curboxWebsites(): List<String> = ids(EntityKind.Network, "curbox").map { rule ->
        require(rule.startsWith("block https://"))
        rule.removePrefix("block https://").also { require(it.isNotBlank()) }
    }
}

object EntityStateClient {
    fun origin(configured: String): String = configured.trimEnd('/').let { url ->
        listOf("/v2/state", "/state", "/status", "/locked", "/lock").firstOrNull { url.endsWith(it) }
            ?.let { url.removeSuffix(it) } ?: url
    }

    fun readUrl(configured: String): String = "${origin(configured)}/locked"

    /** Malformed responses never imply an opening. An empty, valid array does. */
    fun parse(body: String): EntityState? = runCatching {
        val entities = Json.parseToJsonElement(body).jsonArray.map { raw ->
            val entity = raw.jsonObject
            require(entity.keys == setOf("id", "kind", "groups"))
            val id = entity.getValue("id").strictString()
            val kind = EntityKind.valueOf(entity.getValue("kind").strictString())
            val groups = entity.getValue("groups").jsonArray.map { it.strictString() }
            LockedEntity(id, kind, groups)
        }
        require(entities.map { it.kind to it.id }.toSet().size == entities.size)
        EntityState(entities)
    }.getOrNull()

    private fun JsonElement.strictString(): String = jsonPrimitive.let {
        require(it.isString && it.content.isNotBlank() && it.content.none { c -> c == '\n' || c == '\r' || c == '\u0000' })
        it.content
    }
}
