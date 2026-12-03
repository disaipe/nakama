# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
# SecretsPlugin загружается из Rust по имени класса (secrets.rs), аргументы команд
# разбирает Jackson по именам полей: сжатие имён в release сломало бы и то, и другое.
-keep class ru.disaipe.nakama.mobile.SecretsPlugin { *; }
-keep class ru.disaipe.nakama.mobile.SecretName { *; }
-keep class ru.disaipe.nakama.mobile.SecretEntry { *; }
# Kotlin-часть rustls-platform-verifier вызывается только из Rust через JNI.
-keep, includedescriptorclasses class org.rustls.platformverifier.** { *; }
