using Android.Security.Keystore;
using Java.Security;
using Java.Security.Spec;

namespace ScadBuddy;

/// <summary>
/// The pairing's renewal key (#10853, spec docs/superpowers/specs/2026-11-27-devices-design.md
/// "Token renewal"): an ECDSA P-384 key pair in the Android Keystore. The Keystore never
/// exports the private key; the app keeps only its alias. Core keeps the public half from the
/// claim and checks the signature of each renewal challenge with it. The key needs no screen
/// unlock, so <see cref="TaskService"/> can renew with the app behind.
/// </summary>
static class DeviceKey
{
	const string Store = "AndroidKeyStore";

	/// <summary>Makes a key under <paramref name="alias"/> and answers its public half (SubjectPublicKeyInfo, DER), or null when the Keystore cannot make one: the phone then pairs without one.</summary>
	public static byte[]? Create(string alias)
	{
		try
		{
			using var generator = KeyPairGenerator.GetInstance(KeyProperties.KeyAlgorithmEc, Store)!;
			using var builder = new KeyGenParameterSpec.Builder(alias, KeyStorePurpose.Sign);
			using var curve = new ECGenParameterSpec("secp384r1");
			using var spec = builder.SetAlgorithmParameterSpec(curve)!.SetDigests(KeyProperties.DigestSha384)!.Build();
			generator.Initialize(spec);
			using var pair = generator.GenerateKeyPair()!;
			return pair.Public!.GetEncoded();
		}
		catch (Exception error)
		{
			Android.Util.Log.Warn(TaskInbox.LogTag, $"device_key.create outcome=failed error={error.GetType().Name}");
			Delete(alias);
			return null;
		}
	}

	/// <summary>The ASN.1 signature (SHA384withECDSA) of <paramref name="message"/> by the key under <paramref name="alias"/>, or null when the Keystore has no such key.</summary>
	public static byte[]? Sign(string alias, byte[] message)
	{
		using var store = Open();
		if (store.GetKey(alias, null) is not IPrivateKey key) return null;
		using var signature = Signature.GetInstance("SHA384withECDSA")!;
		signature.InitSign(key);
		signature.Update(message);
		return signature.Sign();
	}

	/// <summary>Deletes the key under <paramref name="alias"/>, if there is one.</summary>
	public static void Delete(string? alias)
	{
		if (alias is null) return;
		try
		{
			using var store = Open();
			store.DeleteEntry(alias);
		}
		catch (Exception) { /* No key, or a Keystore that cannot be read: nothing to delete. */ }
	}

	static KeyStore Open()
	{
		var store = KeyStore.GetInstance(Store)!;
		store.Load(null);
		return store;
	}
}
