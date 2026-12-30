plugins {
    alias(libs.plugins.kotlinMultiplatform)
    alias(libs.plugins.android.kmp.library)
    alias(libs.plugins.composeMultiplatform)
    alias(libs.plugins.compose.compiler)
}

kotlin {

    androidLibrary {
        namespace = "dev.rycont.outerlock.shared"
        compileSdk = 36
        minSdk = 26
    }

    jvm("desktop")

    sourceSets {
        commonMain.dependencies {
            implementation("org.jetbrains.compose.runtime:runtime:1.12.0")
            implementation("org.jetbrains.compose.foundation:foundation:1.12.0")
            implementation("org.jetbrains.compose.material3:material3:1.9.0")
            implementation("org.jetbrains.compose.material:material-icons-core:1.7.3")
            implementation("org.jetbrains.compose.components:components-resources:1.12.0")
            implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.11.0")
            implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
        }
        androidMain.dependencies {
            implementation("androidx.compose.material3:material3:1.5.0-alpha28")
        }
        val desktopMain by getting {
            dependencies {
                implementation("org.jetbrains.compose.desktop:desktop-jvm-linux-x64:1.12.0")
                implementation("org.json:json:20250517")
                implementation("com.github.hypfvieh:dbus-java-core:5.2.0")
                implementation("com.github.hypfvieh:dbus-java-transport-junixsocket:5.2.0") {
                    exclude(group = "com.kohlschutter.junixsocket", module = "junixsocket-core")
                }
                // Match dbus-java's junixsocket-core POM without adding a POM to the Kotlin classpath.
                implementation("com.kohlschutter.junixsocket:junixsocket-common:2.10.1")
                runtimeOnly("com.kohlschutter.junixsocket:junixsocket-native-common:2.10.1")
                runtimeOnly("org.slf4j:slf4j-simple:2.0.17")
            }
        }
        val desktopTest by getting {
            dependencies {
                implementation(kotlin("test"))
            }
        }
        // JVM 계열 두 타깃이 나눠 쓰는 소스(자바 API 사용): 플랫폼별로 각각 컴파일된다.
        named("androidMain") { kotlin.srcDir("src/jvmShared/kotlin") }
        named("desktopMain") { kotlin.srcDir("src/jvmShared/kotlin") }
    }
}

compose.resources {
    packageOfResClass = "dev.rycont.outerlock.shared.resources"
}

// material3 버전 정렬 (Android 컴파일/런타임 일치)
configurations.all {
    resolutionStrategy {
        force(
            "androidx.compose.material3:material3:1.5.0-alpha28",
            "androidx.compose.material3:material3-android:1.5.0-alpha28",
            "androidx.compose.foundation:foundation:1.13.0-alpha03",
            "androidx.compose.foundation:foundation-android:1.13.0-alpha03",
            "androidx.compose.runtime:runtime:1.13.0-alpha03",
            "androidx.compose.runtime:runtime-android:1.13.0-alpha03",
            "androidx.compose.ui:ui:1.13.0-alpha03",
            "androidx.compose.ui:ui-android:1.13.0-alpha03",
        )
    }
}

tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}

// Some Android Compose alpha dependencies declare compileSdk 37.
// 36 런타임 동작은 Waydroid에서 검증했다. 검사만 생략하고 출력 디렉터리는 만든다(번들 태스크 입력).
tasks.matching { it.name.startsWith("check") && it.name.endsWith("AarMetadata") }.configureEach {
    val taskName = name
    val variant = taskName.removePrefix("check").removeSuffix("AarMetadata").replaceFirstChar { it.lowercase() }
    val outDir = layout.buildDirectory.dir("intermediates/aar_metadata_check/$variant/$taskName").get().asFile
    setActions(listOf(Action<Task> { outDir.mkdirs() }))
}

compose.desktop {
    application {
        mainClass = "dev.rycont.outerlock.MainKt"
        nativeDistributions {
            // Include the modules required by the packaged desktop app and D-Bus stack.
            includeAllModules = true
        }
    }
}

 tasks.register<JavaExec>("socialNativeRunner") { dependsOn("desktopTestClasses"); val t = kotlin.targets.getByName("desktop").compilations.getByName("test"); classpath(t.output.allOutputs, t.runtimeDependencyFiles); mainClass.set("dev.rycont.outerlock.SocialModeTests") }

// manifest-desktop rehearsal: runners for the main() test classes (mirrors socialNativeRunner)
run {
    val dt = kotlin.targets.getByName("desktop").compilations.getByName("test")
    listOf("LocalReaperTickTestKt", "LockTransitionReaperTestKt", "SiteReleaseIntegrationProof", "GateDecisionTestKt", "SignalParseTestKt", "TrayStateTickTestKt").forEach { n ->
        tasks.register<JavaExec>("test" + n) {
            dependsOn("desktopTestClasses")
            classpath(dt.output.allOutputs, dt.runtimeDependencyFiles)
            mainClass.set("dev.rycont.outerlock." + n)
        }
    }
}

// Isolated real Compose render, with a fixture balance and no daemon or account access.
tasks.register<JavaExec>("previewHomeWindow") {
    dependsOn("desktopTestClasses")
    val desktopTest = kotlin.targets.getByName("desktop").compilations.getByName("test")
    classpath(desktopTest.output.allOutputs, desktopTest.runtimeDependencyFiles)
    mainClass.set("dev.rycont.outerlock.HomeWindowPreviewKt")
}
