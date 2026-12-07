//! Связь с Android без Tauri (`Bridge.kt`): окно и фоновая синхронизация (`SyncWorker`)
//! сначала вызывают `Bridge.init`, он передаёт контекст приложения и хранилище секретов.
//!
//! - HTTPS: reqwest проверяет сертификат сервера через системное хранилище Android
//!   (rustls-platform-verifier), которому нужны JVM и контекст, иначе первый запрос
//!   паникует. Kotlin-часть проверщика подключена в `gen/android/app/build.gradle.kts`.
//! - Секреты: `SecretStore.kt` (AES-GCM ключом Android Keystore) через JNI.
//! - `Bridge.backgroundSync`: один проход синхронизации из WorkManager.

use std::path::Path;
use std::sync::OnceLock;

use jni::errors::ThrowRuntimeExAndDefault;
use jni::objects::{Global, JClass, JObject, JString, JValue};
use jni::{Env, EnvUnowned, JavaVM, jni_sig, jni_str};
use sync_client::secrets::Secrets;

struct Jvm {
    vm: JavaVM,
    secrets: Global<JObject<'static>>,
}

static JVM: OnceLock<Jvm> = OnceLock::new();

#[unsafe(no_mangle)]
pub extern "system" fn Java_ru_disaipe_nakama_mobile_Bridge_init<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    context: JObject<'local>,
    secrets: JObject<'local>,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        if JVM.get().is_some() {
            return Ok(());
        }
        rustls_platform_verifier::android::init_with_env(env, context)?;
        let secrets = env.new_global_ref(secrets)?;
        let _ = JVM.set(Jvm {
            vm: env.get_java_vm()?,
            secrets,
        });
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_ru_disaipe_nakama_mobile_Bridge_backgroundSync<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    data: JString<'local>,
) -> bool {
    env.with_env(|env| -> jni::errors::Result<bool> {
        let data = data.try_to_string(env)?;
        Ok(crate::background_sync(Path::new(&data)))
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// Секреты в `SecretStore.kt`.
pub struct Keystore;

fn call<T>(f: impl FnOnce(&mut Env, &JObject) -> jni::errors::Result<T>) -> Result<T, String> {
    let jvm = JVM
        .get()
        .ok_or("хранилище секретов: Bridge.init не вызван")?;
    jvm.vm
        .attach_current_thread(|env| f(env, &jvm.secrets))
        .map_err(|e: jni::errors::Error| format!("хранилище секретов: {e}"))
}

impl Secrets for Keystore {
    fn get(&self, name: &str) -> Result<Option<String>, String> {
        call(|env, store| {
            let name = env.new_string(name)?;
            let value = env
                .call_method(
                    store,
                    jni_str!("get"),
                    jni_sig!("(Ljava/lang/String;)Ljava/lang/String;"),
                    &[JValue::Object(&name)],
                )?
                .l()?;
            if value.is_null() {
                return Ok(None);
            }
            let value = env.cast_local::<JString>(value)?;
            Ok(Some(value.try_to_string(env)?))
        })
    }

    fn set(&self, name: &str, value: &str) -> Result<(), String> {
        call(|env, store| {
            let name = env.new_string(name)?;
            let value = env.new_string(value)?;
            env.call_method(
                store,
                jni_str!("set"),
                jni_sig!("(Ljava/lang/String;Ljava/lang/String;)V"),
                &[JValue::Object(&name), JValue::Object(&value)],
            )?
            .v()
        })
    }

    fn delete(&self, name: &str) -> Result<(), String> {
        call(|env, store| {
            let name = env.new_string(name)?;
            env.call_method(
                store,
                jni_str!("delete"),
                jni_sig!("(Ljava/lang/String;)V"),
                &[JValue::Object(&name)],
            )?
            .v()
        })
    }
}
