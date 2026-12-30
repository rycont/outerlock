import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.compose.compiler)
}

val localProps = Properties().apply {
    rootProject.file("local.properties").takeIf { it.exists() }?.inputStream()?.use { load(it) }
}
// 읽기 전용 토큰은 git에 두지 않는다: local.properties의 outerlock.readToken 또는 환경변수 OUTERLOCK_READ_TOKEN.
val readToken = localProps.getProperty("outerlock.readToken") ?: System.getenv("OUTERLOCK_READ_TOKEN") ?: ""
// 링크 전용 토큰(폰 역할): local.properties의 outerlock.linkToken 또는 환경변수 OUTERLOCK_LINK_TOKEN.
val linkToken = localProps.getProperty("outerlock.linkToken") ?: System.getenv("OUTERLOCK_LINK_TOKEN") ?: ""

val clientReleaseVersionSource = rootProject.layout.projectDirectory.file(
    "shared/src/jvmShared/kotlin/dev/rycont/outerlock/ClientReleaseVersion.kt",
)
val clientReleaseVersion = Regex("(?m)^internal const val CLIENT_RELEASE_VERSION = ([1-9][0-9]*)$")
    .findAll(providers.fileContents(clientReleaseVersionSource).asText.get())
    .single().groupValues[1].toInt()

android {
    namespace = "dev.rycont.outerlock"
    compileSdk = 36
    defaultConfig {
        applicationId = "dev.rycont.outerlock"
        minSdk = 26
        targetSdk = 36
        versionCode = clientReleaseVersion
        versionName = "v$clientReleaseVersion"
        buildConfigField("boolean", "DEVICE_JWT_POLICY_ENABLED", providers.gradleProperty("outerlock.deviceJwtPolicy").orNull.equals("true", ignoreCase = true).toString())
        buildConfigField("String", "READ_TOKEN", "\"$readToken\"")
        buildConfigField("String", "LINK_TOKEN", "\"$linkToken\"")
    }
    // 기존 설치본과 같은 키. 키스토어(android/outerlock.keystore)는 git에 없다. 따로 보관한다.
    // 키스토어가 없는 빌드 머신(무서명 CI/원격 빌드)에서는 서명 설정을 건너뛰고 unsigned 산출물을 만든다.
    val keystoreFile = rootProject.file("outerlock.keystore")
    if (keystoreFile.exists()) {
        signingConfigs {
            create("outerlock") {
                storeFile = keystoreFile
                storePassword = System.getenv("OUTERLOCK_ANDROID_SIGNING_PASSWORD") ?: ""
                keyAlias = "outerlock"
                keyPassword = System.getenv("OUTERLOCK_ANDROID_SIGNING_PASSWORD") ?: ""
            }
        }
    }
    buildTypes {
        release {
            if (keystoreFile.exists()) {
                signingConfig = signingConfigs.getByName("outerlock")
            }
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        compose = true
        aidl = true
        buildConfig = true
        shaders = false
    }
    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

kotlin {
    jvmToolchain(17)
}

// shared KMP 모듈(신 androidLibrary 플러그인)은 composeResources를 APK 에셋으로 싣지
// 못한다(copyNonXmlValueResourcesForAndroidMain NO-SOURCE → Android의 모든 글자가
// 시스템 폰트로 빠진다). 준비된 공용 리소스를 앱 모듈 assets에 직접 싣는다.
val composeFontsAssets = tasks.register("composeFontsAssets", Copy::class) {
    dependsOn(":shared:copyNonXmlValueResourcesForCommonMain")
    from("../shared/build/generated/compose/resourceGenerator/preparedResources/commonMain/composeResources")
    into(layout.buildDirectory.dir("intermediates/composeAssets/composeResources/dev.rycont.outerlock.shared.resources"))
}
tasks.named("preBuild") { dependsOn(composeFontsAssets) }

// Keep Android Compose compile and runtime versions aligned.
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

// The Android Compose alpha pins currently declare compileSdk 37.
tasks.matching { it.name.startsWith("check") && it.name.endsWith("AarMetadata") }.configureEach { enabled = false }

dependencies {
    val composeBom = platform(libs.androidx.compose.bom)
    implementation(composeBom)

    implementation(project(":shared"))
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.activity.compose)
    implementation("androidx.credentials:credentials:1.5.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.5.0")

    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons.core)

    // Shizuku suspend 게이트(Curbox 대체 후보). provider는 바인더 획득용.
    implementation("dev.rikka.shizuku:api:13.1.5")
    implementation("dev.rikka.shizuku:provider:13.1.5")
    // 숨은 API 리플렉션 필터 해제(우리 프로세스 한정) — ShizukuGate의 IPackageManager 호출용.
    implementation("org.lsposed.hiddenapibypass:hiddenapibypass:6.2")
    debugImplementation(libs.androidx.compose.ui.tooling)
}


android.sourceSets["main"].assets.srcDir("build/intermediates/composeAssets")

// 클린 환경(설정 캐시 미적중) 빌드 검증 대응: compose 플러그인이 태스크를 생성하고 의존을 덮어쓴 뒤에 추가해야 하므로 afterEvaluate에서 등록한다.
afterEvaluate {
    tasks.findByName("composeFontsAssets")?.dependsOn(
        ":shared:prepareComposeResourcesTaskForCommonMain",
        ":shared:convertXmlValueResourcesForCommonMain",
    )
}

// 기기 토큰은 git에 두지 않는다: local.properties의 outerlock.accessDeviceToken 또는 환경변수 OUTERLOCK_ACCESS_DEVICE_TOKEN.
// 비어 있으면 앱은 접근 모드 런타임을 올리지 않는다(AccessBootstrap이 조기 return).
android.defaultConfig {
    buildConfigField("String", "ACCESS_DEVICE_TOKEN", "\"${localProps.getProperty("outerlock.accessDeviceToken") ?: System.getenv("OUTERLOCK_ACCESS_DEVICE_TOKEN") ?: ""}\"")
}

// Candidate app-module dependency. No manifest registration until permission/config flow ready.
dependencies { implementation("com.google.android.gms:play-services-location:21.3.0") }

dependencies { implementation("androidx.fragment:fragment:1.8.5") }

dependencies { testImplementation("junit:junit:4.13.2"); testImplementation("org.json:json:20250517") }


