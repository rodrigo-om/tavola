import java.io.File

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

fun readRootVersion(): String {
    val override = providers.gradleProperty("tavolaVersion").orNull
    if (!override.isNullOrBlank()) return override.removePrefix("v")
    val pkg = rootProject.file("../package.json")
    if (pkg.exists()) {
        val match = Regex("\"version\"\\s*:\\s*\"([^\"]+)\"").find(pkg.readText())
        if (match != null) return match.groupValues[1]
    }
    return "0.4.0"
}

fun computeVersionCode(semver: String): Int {
    val parts = semver.split("-", limit = 2)[0].split(".").map { it.toIntOrNull() ?: 0 }
    val major = parts.getOrElse(0) { 0 }
    val minor = parts.getOrElse(1) { 0 }
    val patch = parts.getOrElse(2) { 0 }
    return (major * 10000) + (minor * 100) + patch
}

val appVersionName = readRootVersion()
val appVersionCode = computeVersionCode(appVersionName).coerceAtLeast(1)

android {
    namespace = "dev.tavola.android"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.tavola.android"
        minSdk = 26
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersionName
    }

    val keystorePath = System.getenv("ANDROID_KEYSTORE_PATH")
    val keystorePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
    val keyAliasName = System.getenv("ANDROID_KEY_ALIAS")
    val keyPasswordValue = System.getenv("ANDROID_KEY_PASSWORD")
    val hasReleaseSigning =
        !keystorePath.isNullOrBlank() &&
            File(keystorePath).exists() &&
            !keystorePassword.isNullOrBlank() &&
            !keyAliasName.isNullOrBlank() &&
            !keyPasswordValue.isNullOrBlank()

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = File(keystorePath!!)
                storePassword = keystorePassword
                keyAlias = keyAliasName
                keyPassword = keyPasswordValue
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            signingConfig = if (hasReleaseSigning) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
}
