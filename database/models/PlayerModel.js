import mongoose from 'mongoose';

const playerSchema = new mongoose.Schema({
  username: { type: String, required: true, trim: true, maxlength: 20 },        //trim : pour inclurer le caractère " "
  score:    { type: Number, default: 0 }
});

export default mongoose.model('PlayerModel', playerSchema);
