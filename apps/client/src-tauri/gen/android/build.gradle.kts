buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        classpath("com.android.tools.build:gradle:9.5.2")
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.2.10")
    }
}

allprojects {
    repositories {
        google()
        mavenCentral()
    }
}

tasks.register("clean").configure {
    delete("build")
}


// tauri-plugin-opener 等插件模块默认 compileSdk 34，而 tauri-android
// 要求依赖方 compileSdk >= 36；统一所有子项目到 36（与 app 一致）。
subprojects {
    afterEvaluate {
        extensions.findByName("android")?.let { ext ->
            runCatching {
                ext.javaClass.getMethod("setCompileSdk", Integer::class.java)
                    .invoke(ext, 36)
            }
        }
    }
}
